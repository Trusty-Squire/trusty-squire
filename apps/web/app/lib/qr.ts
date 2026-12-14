// 100% local in-browser QR code decoding from an image File/Blob.
// The uploaded QR screenshot NEVER leaves the user's browser.

interface BarcodeDetectorLike {
  detect(source: ImageBitmapSource): Promise<Array<{ rawValue?: string }>>;
}

type BarcodeDetectorCtor = new (options?: { formats?: string[] }) => BarcodeDetectorLike;

async function loadImageSource(file: Blob): Promise<{
  source: ImageBitmap | HTMLImageElement;
  width: number;
  height: number;
  cleanup: () => void;
}> {
  if (typeof createImageBitmap === "function") {
    try {
      const bitmap = await createImageBitmap(file);
      return {
        source: bitmap,
        width: bitmap.width,
        height: bitmap.height,
        cleanup: () => bitmap.close(),
      };
    } catch {
      // Fall through to HTMLImageElement loader below.
    }
  }
  const objectUrl = URL.createObjectURL(file);
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error("Couldn't read image file."));
      el.src = objectUrl;
    });
    return {
      source: img,
      width: img.naturalWidth || img.width,
      height: img.naturalHeight || img.height,
      cleanup: () => URL.revokeObjectURL(objectUrl),
    };
  } catch (err) {
    URL.revokeObjectURL(objectUrl);
    throw err;
  }
}

export async function decodeQrFromImageFile(file: Blob): Promise<string | null> {
  const loaded = await loadImageSource(file);
  try {
    const Detector = (globalThis as { BarcodeDetector?: BarcodeDetectorCtor }).BarcodeDetector;
    if (typeof Detector === "function") {
      try {
        const detector = new Detector({ formats: ["qr_code"] });
        const results = await detector.detect(loaded.source);
        const raw = results.find((r) => typeof r.rawValue === "string" && r.rawValue.length > 0)
          ?.rawValue;
        if (raw !== undefined) return raw.trim();
      } catch {
        // Native detector unavailable for this format/browser; fall through to jsQR.
      }
    }

    const canvas = document.createElement("canvas");
    canvas.width = loaded.width;
    canvas.height = loaded.height;
    const ctx = canvas.getContext("2d", { willReadFrequently: true });
    if (ctx === null) return null;
    ctx.drawImage(loaded.source, 0, 0, loaded.width, loaded.height);
    const imageData = ctx.getImageData(0, 0, loaded.width, loaded.height);
    const { default: jsQR } = await import("jsqr");
    const decoded = jsQR(imageData.data, imageData.width, imageData.height);
    return decoded !== null && decoded.data.trim().length > 0 ? decoded.data.trim() : null;
  } finally {
    loaded.cleanup();
  }
}
