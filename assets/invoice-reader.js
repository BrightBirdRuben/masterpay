/* Browser-side invoice reading. The invoice stays in the browser until the user submits.
   PDF.js extracts an embedded text layer; Tesseract.js OCRs scans and images locally. */
(function () {
  const PDFJS_VERSION = "3.11.174";
  const PDFJS_SRC = `https://cdnjs.cloudflare.com/ajax/libs/pdf.js/${PDFJS_VERSION}/pdf.min.js`;
  const PDFJS_WORKER = `https://cdnjs.cloudflare.com/ajax/libs/pdf.js/${PDFJS_VERSION}/pdf.worker.min.js`;
  const TESSERACT_SRC = "https://cdn.jsdelivr.net/npm/tesseract.js@5.1.1/dist/tesseract.min.js";

  function loadScript(src) {
    return new Promise((resolve, reject) => {
      const existing = document.querySelector(`script[data-src="${src}"]`);
      if (existing?.dataset.loaded === "true") return resolve();
      if (existing) {
        existing.addEventListener("load", resolve, { once: true });
        existing.addEventListener("error", reject, { once: true });
        return;
      }
      const script = document.createElement("script");
      script.src = src;
      script.async = true;
      script.dataset.src = src;
      script.onload = () => { script.dataset.loaded = "true"; resolve(); };
      script.onerror = () => reject(new Error("De gratis uitleesmodule kon niet worden geladen. Controleer je internetverbinding."));
      document.head.appendChild(script);
    });
  }

  async function getPdfText(file) {
    await loadScript(PDFJS_SRC);
    if (!window.pdfjsLib) throw new Error("PDF-uitlezing is niet beschikbaar.");
    window.pdfjsLib.GlobalWorkerOptions.workerSrc = PDFJS_WORKER;
    const bytes = new Uint8Array(await file.arrayBuffer());
    const pdf = await window.pdfjsLib.getDocument({ data: bytes }).promise;
    let text = "";
    const pageCount = Math.min(pdf.numPages, 4);
    for (let pageNum = 1; pageNum <= pageCount; pageNum += 1) {
      const page = await pdf.getPage(pageNum);
      const content = await page.getTextContent();
      text += content.items.map(item => item.str || "").join(" ") + "\n";
    }
    if (text.replace(/\s/g, "").length > 50) return text;

    await loadScript(TESSERACT_SRC);
    if (!window.Tesseract) throw new Error("OCR is niet beschikbaar.");
    const worker = await window.Tesseract.createWorker("nld+eng", 1, {
      logger: message => window.dispatchEvent(new CustomEvent("invoice-ocr-progress", { detail: message }))
    });
    try {
      text = "";
      for (let pageNum = 1; pageNum <= pageCount; pageNum += 1) {
        const page = await pdf.getPage(pageNum);
        const viewport = page.getViewport({ scale: 1.7 });
        const canvas = document.createElement("canvas");
        canvas.width = Math.ceil(viewport.width);
        canvas.height = Math.ceil(viewport.height);
        await page.render({ canvasContext: canvas.getContext("2d"), viewport }).promise;
        const result = await worker.recognize(canvas);
        text += result.data.text + "\n";
        canvas.width = 0;
        canvas.height = 0;
      }
      return text;
    } finally {
      await worker.terminate();
    }
  }

  async function getImageText(file) {
    await loadScript(TESSERACT_SRC);
    if (!window.Tesseract) throw new Error("OCR is niet beschikbaar.");
    const worker = await window.Tesseract.createWorker("nld+eng", 1, {
      logger: message => window.dispatchEvent(new CustomEvent("invoice-ocr-progress", { detail: message }))
    });
    try {
      const result = await worker.recognize(file);
      return result.data.text;
    } finally {
      await worker.terminate();
    }
  }

  function xmlText(file) {
    return file.text().then(text => {
      const doc = new DOMParser().parseFromString(text, "application/xml");
      if (doc.querySelector("parsererror")) throw new Error("Dit XML-bestand lijkt geen geldige factuur te bevatten.");
      return doc.documentElement.textContent || "";
    });
  }

  function parseDateNearLabel(text, labels) {
    const pattern = new RegExp(`(?:${labels})[^\\d]{0,32}(\\d{1,2}[./-]\\d{1,2}[./-]\\d{2,4}|\\d{4}-\\d{2}-\\d{2})`, "i");
    const match = text.match(pattern);
    if (!match) return "";
    const raw = match[1];
    if (/^\\d{4}-/.test(raw)) return raw;
    const [day, month, yearRaw] = raw.split(/[./-]/);
    let year = Number(yearRaw);
    if (year < 100) year += year < 70 ? 2000 : 1900;
    return `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
  }

  function parseAmount(text) {
    const match = text.match(/(?:totaal\s*(?:te\s*betalen|incl\.?\s*(?:btw|vat))|te\s*betalen|grand\s*total|total\s*due)[^\d€]{0,32}€?\s*([\d.\s]+[,\.][\d]{2})/i);
    if (!match) return "";
    let value = match[1].replace(/\s/g, "");
    if (value.includes(",")) value = value.replace(/\./g, "").replace(",", ".");
    else if ((value.match(/\./g) || []).length > 1) value = value.replace(/\./g, "");
    const amount = Number(value);
    return Number.isFinite(amount) ? amount : "";
  }

  function parseInvoice(text) {
    const reference = text.match(/(?:factuurnummer|factuur\s*(?:nr\.?|nummer)|invoice\s*(?:no\.?|number))\s*[:#-]?\s*([A-Z0-9][A-Z0-9\/-]{2,})/i)?.[1] || "";
    return {
      reference,
      date: parseDateNearLabel(text, "factuurdatum|datum factuur|invoice date|date of invoice"),
      dueDate: parseDateNearLabel(text, "vervaldatum|te betalen voor|uiterste betaaldatum|due date|payment due"),
      amount: parseAmount(text),
      text: text.slice(0, 12000)
    };
  }

  async function read(file) {
    const name = file.name.toLowerCase();
    let text;
    if (name.endsWith(".xml")) text = await xmlText(file);
    else if (name.endsWith(".pdf")) text = await getPdfText(file);
    else if (/\.(png|jpe?g|webp)$/i.test(name)) text = await getImageText(file);
    else throw new Error("Voor uitlezen kies je een PDF, XML, JPG of PNG. Andere stukken kun je later als bewijs toevoegen.");
    const parsed = parseInvoice(text);
    if (!parsed.reference && !parsed.date && !parsed.dueDate && !parsed.amount) {
      parsed.notice = "We konden geen kerngegevens met voldoende zekerheid herkennen. Vul de velden hieronder zelf in.";
    }
    return parsed;
  }

  window.InvoiceReader = { read };
})();
