// Preview rendering: text, images, PDF, audio and video.
import { convertFileSrc, invoke } from "./api.js";
import { t } from "./i18n.js";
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
        this.pdfRenderPage = null;
        this.renderToken = 0;
        // Programmatisch fokussierbar (kein Tab-Stopp im normalen DOM-Tab-
        // verkehr): der Tab-Zyklus des Ansichtsmodus nimmt die Vorschau-
        // fläche als letzten Stopp auf, damit Pfeile dort scrollen können.
        this.content.tabIndex = -1;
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
        this.pdfRenderPage = null;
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

    // Focus stops inside the preview panel, in DOM order (head button,
    // PDF prev/next, unsupported/media controls), with the scrollable
    // content area itself as the final stop. Used by the Tab cycle in
    // main.js wireKeyboard(); the source pane's list body is stop zero.
    focusableControls() {
        const panel = this.pane.el.querySelector(".preview-panel");
        if (!panel || !this.isOpen) return [];
        const inner = Array.from(
            panel.querySelectorAll("button:not([disabled]), audio[controls], video[controls]"),
        ).filter((element) => element.getClientRects().length > 0);
        return [...inner, this.content];
    }

    async goToPdfPage(page) {
        if (!this.pdfDocument || !this.pdfRenderPage) return false;
        const target = Math.min(Math.max(1, page), this.pdfDocument.numPages);
        if (target === this.pdfPage) return false;
        this.pdfPage = target;
        await this.pdfRenderPage();
        return true;
    }

    prevPdfPage() {
        return this.goToPdfPage(this.pdfPage - 1);
    }

    nextPdfPage() {
        return this.goToPdfPage(this.pdfPage + 1);
    }

    // Arrow/Page/Home/End/Space handling while focus is inside the
    // preview. PDF turns pages; everything else scrolls the content.
    // Returns true when the key was consumed (event already stopped).
    handlePreviewKey(event) {
        const key = event.key;
        const isPdf = Boolean(this.pdfDocument && this.pdfRenderPage);
        const line = 56;
        const page = Math.max(120, Math.floor(this.content.clientHeight * 0.9));
        const consume = (action) => {
            event.preventDefault();
            event.stopPropagation();
            action();
            return true;
        };
        if (isPdf) {
            if (key === "ArrowDown" || key === "PageDown" || key === "ArrowRight") {
                return consume(() => { this.nextPdfPage(); });
            }
            if (key === "ArrowUp" || key === "PageUp" || key === "ArrowLeft") {
                return consume(() => { this.prevPdfPage(); });
            }
            if (key === "Home") {
                return consume(() => { this.goToPdfPage(1); });
            }
            if (key === "End") {
                return consume(() => { this.goToPdfPage(this.pdfDocument.numPages); });
            }
            if (key === " " && document.activeElement === this.content) {
                return consume(() => {
                    if (event.shiftKey) this.prevPdfPage(); else this.nextPdfPage();
                });
            }
        } else {
            if (key === "ArrowDown") return consume(() => { this.content.scrollTop += line; });
            if (key === "ArrowUp") return consume(() => { this.content.scrollTop -= line; });
            if (key === "ArrowRight") return consume(() => { this.content.scrollLeft += line; });
            if (key === "ArrowLeft") return consume(() => { this.content.scrollLeft -= line; });
            if (key === "PageDown") return consume(() => { this.content.scrollTop += page; });
            if (key === "PageUp") return consume(() => { this.content.scrollTop -= page; });
            if (key === "Home") return consume(() => { this.content.scrollTop = 0; });
            if (key === "End") return consume(() => { this.content.scrollTop = this.content.scrollHeight; });
        }
        if (key === " " && document.activeElement === this.content) {
            const delta = event.shiftKey ? -page : page;
            return consume(() => { this.content.scrollTop += delta; });
        }
        return false;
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
            this.showUnsupported(path, name, t("preview.noPreview"));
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
                this.showUnsupported(path, name, t("preview.noPreview"));
            }
        } catch (error) {
            if (token === this.renderToken) {
                this.showUnsupported(path, name, t("preview.failed", { error }));
            }
        }
    }

    async showText(path) {
        const preview = await invoke("read_text_preview", { path });
        this.encodingElement.textContent = preview.encoding + (preview.truncated ? t("preview.truncatedSuffix") : "");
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
            this.showUnsupported(path, name, t("preview.imageDecodeFailed"));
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
                t("preview.mediaUnsupported"),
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
                <button class="secondary btn-open-default">${t("preview.openWithDefault")}</button>
            </div>`;
        this.content.querySelector(".btn-open-default")?.addEventListener("click", () => {
            invoke("open_default", { path }).catch((error) => {
                this.pane.app?.setStatus(t("preview.couldNotOpen", { error }), true);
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
                <button class="secondary btn-pdf-prev" title="${t("preview.previousPage")}" aria-label="${t("preview.previousPage")}">◀</button>
                <span class="pdf-page-label">${t("preview.pageOf", { page: 1, total: "?" })}</span>
                <button class="secondary btn-pdf-next" title="${t("preview.nextPage")}" aria-label="${t("preview.nextPage")}">▶</button>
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
            label.textContent = t("preview.pageOf", { page: this.pdfPage, total: this.pdfDocument.numPages });
        };
        this.pdfRenderPage = render;
        await render();
        this.content.querySelector(".btn-pdf-prev").addEventListener("click", () => { this.prevPdfPage(); });
        this.content.querySelector(".btn-pdf-next").addEventListener("click", () => { this.nextPdfPage(); });
    }
}
