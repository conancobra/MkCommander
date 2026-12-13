// Preview rendering: text, images, PDF, audio and video.
import { convertFileSrc, invoke } from "./api.js";
import { escapeHtml, previewKindForName } from "./util.js";

export class PreviewController {
    constructor(pane) {
        this.pane = pane;
        this.content = pane.el.querySelector(".preview-content");
        this.nameElement = pane.el.querySelector(".preview-name");
        this.encodingElement = pane.el.querySelector(".preview-encoding");
        this.current = null;
        this.media = null;
        this.pdfDocument = null;
        this.pdfPage = 1;
        this.renderToken = 0;
    }

    get isOpen() {
        return this.pane.el.classList.contains("previewing");
    }

    isShowing(key) {
        return this.isOpen && this.current && this.current.key === key;
    }

    close() {
        this.renderToken += 1;
        this.stopMedia();
        this.closePdf();
        this.content.innerHTML = "";
        this.content.scrollTop = 0;
        this.nameElement.textContent = "";
        this.encodingElement.textContent = "";
        this.current = null;
        this.pane.el.classList.remove("previewing");
    }

    stopMedia() {
        if (this.media) {
            try {
                this.media.pause();
                this.media.removeAttribute("src");
                this.media.load();
            } catch {
                /* ignore */
            }
            this.media = null;
        }
    }

    closePdf() {
        if (this.pdfDocument) {
            try {
                this.pdfDocument.destroy();
            } catch {
                /* ignore */
            }
            this.pdfDocument = null;
        }
    }

    togglePlayback() {
        if (!this.media) return false;
        if (this.media.paused) {
            this.media.play().catch(() => {});
        } else {
            this.media.pause();
        }
        return true;
    }

    async show({ key, path, name, remote, auto = false }) {
        this.close();
        this.current = { key, path, name, remote };
        this.pane.el.classList.add("previewing");
        this.nameElement.textContent = name;
        const token = ++this.renderToken;

        const kindByName = previewKindForName(name);
        let info = { kind: kindByName, supported: kindByName !== "unknown" };
        try {
            info = await invoke("preview_info", { path });
        } catch {
            /* keep extension-based guess */
        }
        if (token !== this.renderToken) return;
        if (!info.supported && kindByName === "unknown") {
            if (auto) {
                this.close();
                return;
            }
            this.showUnsupported(path, name, "No preview is available for this file type.");
            return;
        }

        const kind = info.kind === "unsupported" ? kindByName : info.kind;
        try {
            if (kind === "text") {
                await this.showText(path);
            } else if (kind === "image") {
                this.showImage(path, name);
            } else if (kind === "pdf") {
                await this.showPdf(path);
            } else if (kind === "audio") {
                this.showMedia("audio", path, name);
            } else if (kind === "video") {
                this.showMedia("video", path, name);
            } else {
                this.showUnsupported(path, name, "No preview is available for this file type.");
            }
        } catch (error) {
            if (token === this.renderToken) {
                this.showUnsupported(path, name, `Preview failed: ${error}`);
            }
        }
    }

    async showText(path) {
        const preview = await invoke("read_text_preview", { path });
        this.encodingElement.textContent = preview.encoding + (preview.truncated ? " · truncated" : "");
        const pre = document.createElement("pre");
        pre.textContent = preview.content;
        this.content.innerHTML = "";
        this.content.appendChild(pre);
    }

    showImage(path, name) {
        const image = document.createElement("img");
        image.src = convertFileSrc(path);
        image.alt = name;
        image.addEventListener("error", () => {
            this.showUnsupported(path, name, "The image could not be decoded.");
        });
        this.content.innerHTML = "";
        this.content.appendChild(image);
    }

    showMedia(tag, path, name) {
        this.content.innerHTML = "";
        const media = document.createElement(tag);
        media.controls = true;
        media.preload = "metadata";
        media.src = convertFileSrc(path);
        media.addEventListener("error", () => {
            this.showUnsupported(
                path,
                name,
                "This media format is not supported by the embedded player. Use the system player instead.",
            );
        });
        this.media = media;
        this.content.appendChild(media);
        if (tag === "video") {
            media.style.maxHeight = "100%";
        }
    }

    showUnsupported(path, name, message) {
        this.stopMedia();
        this.content.innerHTML = `
            <div class="preview-note">
                <p>${escapeHtml(message)}</p>
                <button class="secondary btn-open-default">Open with default application</button>
            </div>`;
        this.content.querySelector(".btn-open-default")?.addEventListener("click", () => {
            invoke("open_default", { path }).catch((error) => {
                this.pane.app?.setStatus(`Could not open file: ${error}`, true);
            });
        });
        this.nameElement.textContent = name;
    }

    async showPdf(path) {
        const pdfjs = await import("../vendor/pdf.min.mjs");
        pdfjs.GlobalWorkerOptions.workerSrc = new URL("../vendor/pdf.worker.min.mjs", import.meta.url).href;
        const url = convertFileSrc(path);
        this.content.innerHTML = `
            <div class="pdf-bar">
                <button class="secondary btn-pdf-prev" title="Previous page">◀</button>
                <span class="pdf-page-label">Page 1</span>
                <button class="secondary btn-pdf-next" title="Next page">▶</button>
                <span class="spacer" style="flex:1"></span>
                <span class="hint pdf-zoom-label"></span>
            </div>
            <div class="pdf-stage"><canvas></canvas></div>`;
        const canvas = this.content.querySelector("canvas");
        const stage = this.content.querySelector(".pdf-stage");
        const label = this.content.querySelector(".pdf-page-label");
        const token = this.renderToken;
        this.pdfDocument = await pdfjs.getDocument({ url, isEvalSupported: false }).promise;
        if (token !== this.renderToken) {
            this.closePdf();
            return;
        }
        this.pdfPage = 1;
        const render = async () => {
            if (!this.pdfDocument) return;
            const page = await this.pdfDocument.getPage(this.pdfPage);
            if (token !== this.renderToken) return;
            const base = page.getViewport({ scale: 1 });
            const available = Math.max(160, (stage.clientWidth || 640) - 24);
            const scale = Math.min(available / base.width, 2.5);
            const viewport = page.getViewport({ scale });
            const ratio = window.devicePixelRatio || 1;
            canvas.width = Math.floor(viewport.width * ratio);
            canvas.height = Math.floor(viewport.height * ratio);
            canvas.style.width = `${Math.floor(viewport.width)}px`;
            canvas.style.height = `${Math.floor(viewport.height)}px`;
            const context = canvas.getContext("2d");
            context.setTransform(ratio, 0, 0, ratio, 0, 0);
            await page.render({ canvasContext: context, viewport, transform: [ratio, 0, 0, ratio, 0, 0] }).promise;
            label.textContent = `Page ${this.pdfPage} / ${this.pdfDocument.numPages}`;
        };
        await render();
        this.content.querySelector(".btn-pdf-prev").addEventListener("click", async () => {
            if (this.pdfPage > 1) {
                this.pdfPage -= 1;
                await render();
            }
        });
        this.content.querySelector(".btn-pdf-next").addEventListener("click", async () => {
            if (this.pdfDocument && this.pdfPage < this.pdfDocument.numPages) {
                this.pdfPage += 1;
                await render();
            }
        });
    }
}
