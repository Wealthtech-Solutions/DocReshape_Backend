import path from "node:path";
import { createIsomorphicCanvasFactory, getDocumentProxy, renderPageAsImage } from "unpdf";
import type { Worker } from "tesseract.js";
import { InvalidDocumentError, parseDocument, UnsupportedConversionError } from "./conversionErrors";

type Pdf = Awaited<ReturnType<typeof getDocumentProxy>>;
type PdfOptions = Parameters<typeof getDocumentProxy>[1];
const canvasImport = () => import("@napi-rs/canvas");
const ocrBudgetMs = 60_000;

export async function openPdfForRaster(buffer: Buffer, pdfOptions: PdfOptions) {
  const CanvasFactory = await createIsomorphicCanvasFactory(canvasImport).catch(() => {
    throw new UnsupportedConversionError("PDF page rendering is unavailable on this server.");
  });
  return parseDocument("PDF", () => getDocumentProxy(new Uint8Array(buffer), { ...pdfOptions, CanvasFactory }));
}

export function renderPdfPage(pdf: Pdf, page: number, scale: number) {
  return parseDocument("PDF", () => renderPageAsImage(pdf, page, { scale, canvasImport }));
}

export function createPdfOcr(buffer: Buffer, pdfOptions: PdfOptions) {
  let rasterPdf: Pdf | undefined;
  let worker: Worker | undefined;
  let deadline = 0;

  async function withinBudget<T>(run: () => Promise<T>) {
    const timeoutError = () => new InvalidDocumentError(
      "Text recognition took too long. Split the PDF into smaller parts and try again.",
    );
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw timeoutError();

    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        run(),
        new Promise<never>((_, reject) => { timer = setTimeout(() => reject(timeoutError()), remaining); }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  async function startWorker() {
    const { createWorker, OEM } = await import("tesseract.js");
    const modelDirectory = path.join(path.dirname(require.resolve("@tesseract.js-data/eng")), "4.0.0_best_int");
    return new Promise<Worker>((resolve, reject) => {
      void createWorker("eng", OEM.LSTM_ONLY, {
        langPath: modelDirectory,
        cacheMethod: "none",
        errorHandler: reject,
      }).then(resolve, reject);
    });
  }

  return {
    async recognize(pageNumber: number, { width, height }: { width: number; height: number }) {
      deadline ||= Date.now() + ocrBudgetMs;
      if (!rasterPdf) {
        rasterPdf = await openPdfForRaster(buffer, pdfOptions);
      }

      const scale = Math.min(3.5, 2800 / Math.max(width, height), Math.sqrt(5_000_000 / (width * height)));
      if (!Number.isFinite(scale) || Math.min(width, height) * scale < 1) {
        throw new InvalidDocumentError("This PDF contains a page too narrow for text recognition.");
      }
      const pdf = rasterPdf;
      const image = await withinBudget(() => renderPdfPage(pdf, pageNumber, scale));
      (await pdf.getPage(pageNumber)).cleanup();

      if (!worker) {
        const starting = startWorker();
        try {
          worker = await withinBudget(() => starting);
        } catch (error) {
          void starting.then((engine) => engine.terminate()).catch(() => {});
          if (error instanceof InvalidDocumentError) throw error;
          throw new UnsupportedConversionError("Scan recognition is unavailable on this server.", { cause: error });
        }
      }
      const engine = worker;
      try {
        const { PSM } = await import("tesseract.js");
        const { data } = await withinBudget(async () => {
          await engine.setParameters({
            tessedit_pageseg_mode: PSM.AUTO,
            user_defined_dpi: String(Math.round(scale * 72)),
          });
          return engine.recognize(Buffer.from(image), {}, { text: false, tsv: true });
        });
        return { tsv: data.tsv ?? "", scale };
      } catch (error) {
        if (error instanceof InvalidDocumentError) throw error;
        throw new InvalidDocumentError("Could not read the scanned page. Try a clearer copy.", { cause: error });
      }
    },

    async close() {
      await Promise.all([worker?.terminate(), rasterPdf?.destroy()]);
    },
  };
}
