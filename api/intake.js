// Vercel serverless boundary for the Master Pay / Master Incasso intake.
// No CollectOnline credentials are stored in the repository. Configure them as Vercel
// Environment Variables only after the CollectOnline account is available.
export const config = {
  api: {
    bodyParser: { sizeLimit: "4mb" }
  }
};

const MAX_FILE_BYTES = 2_500_000;
const LANG = "nl";
const COUNTRY = "BE";

function send(res, status, body) {
  res.status(status).setHeader("Cache-Control", "no-store").json(body);
}

function configured() {
  return Boolean(
    process.env.COLLECTONLINE_ENABLED === "true" &&
    process.env.COLLECTONLINE_BASE_URL &&
    process.env.COLLECTONLINE_API_KEY &&
    process.env.COLLECTONLINE_INVOICE_TYPE_UUID
  );
}

function cleanId(value) {
  return String(value || "").toUpperCase().replace(/[^A-Z0-9]/g, "");
}

function slug(value) {
  return String(value || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 60);
}

function creditorReference(creditor) {
  return cleanId(creditor.companyNumber || creditor.vatNumber) ||
    slug(creditor.companyName || creditor.lastName || creditor.email);
}

function debtorReference(debtor) {
  return cleanId(debtor.companyNumber) ||
    slug([debtor.companyName || debtor.lastName, debtor.postalCode, debtor.city].filter(Boolean).join("-"));
}

function parseBody(req) {
  if (req.body && typeof req.body === "object") return req.body;
  if (typeof req.body === "string") {
    try { return JSON.parse(req.body); } catch { return null; }
  }
  return null;
}

function requiredText(value, label) {
  if (typeof value !== "string" || !value.trim()) throw new Error(`Vul ${label} in.`);
  return value.trim();
}

function validateSubmission(body) {
  if (!body || typeof body !== "object") throw new Error("De aanvraag is leeg of ongeldig.");
  const creditor = body.creditor || {};
  const debtor = body.debtor || {};
  const invoice = body.invoice || {};
  requiredText(creditor.companyName || creditor.lastName, "de naam van de schuldeiser");
  requiredText(creditor.email, "het e-mailadres van de schuldeiser");
  requiredText(debtor.companyName || debtor.lastName, "de naam van de debiteur");
  requiredText(invoice.reference, "het factuurnummer");
  requiredText(invoice.date, "de factuurdatum");
  requiredText(invoice.dueDate, "de vervaldatum");
  const amount = Number(invoice.amount);
  if (!Number.isFinite(amount) || amount <= 0) throw new Error("Het factuurbedrag moet groter zijn dan nul.");
  if (!/^\d{4}-\d{2}-\d{2}$/.test(invoice.date) || !/^\d{4}-\d{2}-\d{2}$/.test(invoice.dueDate)) {
    throw new Error("Gebruik datums in formaat JJJJ-MM-DD.");
  }
  if (invoice.dueDate < invoice.date) throw new Error("De vervaldatum ligt vóór de factuurdatum.");
  const docs = [invoice.file, ...(Array.isArray(body.attachments) ? body.attachments : [])].filter(Boolean);
  if (!docs.length) throw new Error("Voeg de factuur als bestand toe.");
  for (const file of docs) {
    if (!file.name || !file.data) throw new Error("Een toegevoegd bestand heeft geen naam of inhoud.");
    const bytes = Math.floor(String(file.data).replace(/^data:[^,]+,/, "").length * 3 / 4);
    if (bytes > MAX_FILE_BYTES) throw new Error("Een bestand is te groot voor deze voorbereide koppeling (max. 2,5 MB per bestand).");
  }
  return { creditor, debtor, invoice, docs };
}

function apiBase() {
  return process.env.COLLECTONLINE_BASE_URL.replace(/\/+$/, "");
}

async function coRequest(path, method = "GET", data, headers = {}) {
  const response = await fetch(`${apiBase()}${path}`, {
    method,
    headers: {
      "Accept": "application/json",
      "Api-Key": process.env.COLLECTONLINE_API_KEY,
      ...(data ? { "Content-Type": "application/json" } : {}),
      ...headers
    },
    ...(data ? { body: JSON.stringify(data) } : {})
  });
  const raw = await response.text();
  let payload = null;
  try { payload = raw ? JSON.parse(raw) : null; } catch { payload = { message: raw }; }
  if (!response.ok) {
    const err = new Error(`CollectOnline gaf HTTP ${response.status} terug.`);
    err.status = response.status;
    err.providerMessage = payload?.message || payload?.detail || null;
    throw err;
  }
  return { payload, headers: response.headers };
}

async function listAll(path, extraHeaders = {}) {
  const all = [];
  let page = 1;
  for (let count = 0; count < 10; count += 1) {
    const { payload, headers } = await coRequest(path, "GET", undefined, {
      "X-API-NEXT-PAGE": String(page),
      "X-API-PAGE-LIMIT": "200",
      ...extraHeaders
    });
    if (Array.isArray(payload)) all.push(...payload);
    else if (Array.isArray(payload?.items)) all.push(...payload.items);
    const next = headers.get("X-API-NEXT-PAGE");
    if (!next || next === "null" || next === "false") break;
    page = Number(next);
    if (!Number.isFinite(page) || page <= 0) break;
  }
  return all;
}

async function resolveCreditor(input) {
  const reference = creditorReference(input);
  const existing = await listAll("/api/creditor");
  const id = cleanId(input.companyNumber || input.vatNumber);
  const match = existing.find(item =>
    (id && cleanId(item.companyNumber || item.vatNumber) === id) ||
    (reference && String(item.reference || "").toUpperCase() === reference)
  );
  if (match?.uuid) return match.uuid;

  let defaults = { interestSettings: [], dossierMeta: [], invoiceMeta: [], useBaseCreditor: true };
  if (process.env.COLLECTONLINE_CREDITOR_DEFAULTS_JSON) {
    try { defaults = { ...defaults, ...JSON.parse(process.env.COLLECTONLINE_CREDITOR_DEFAULTS_JSON) }; }
    catch { throw new Error("De CollectOnline-standaardinstellingen in Vercel zijn geen geldige JSON."); }
  }
  const payload = {
    ...defaults,
    reference,
    companyName: input.companyName || undefined,
    firstName: input.firstName || undefined,
    lastName: input.lastName || undefined,
    vatNumber: input.vatNumber || undefined,
    companyNumber: input.companyNumber || undefined,
    street: input.street || undefined,
    houseNumber: input.houseNumber || undefined,
    postalCode: input.postalCode || undefined,
    city: input.city || undefined,
    country: input.country || COUNTRY,
    language: input.language || LANG,
    email: input.email,
    telephone: input.telephone || undefined
  };
  const { payload: created } = await coRequest("/api/creditor", "POST", payload);
  const creditorUuid = created?.uuid || created?.creditor?.uuid;
  if (!creditorUuid) throw new Error("CollectOnline heeft geen schuldeiser-ID teruggegeven.");
  return creditorUuid;
}

async function resolveDebtor(input, creditorUuid) {
  const reference = debtorReference(input);
  const existing = await listAll("/api/debtor", { "X-API-FILTER-REFERENCE": reference });
  const match = existing.find(item => String(item.reference || "").toUpperCase() === reference);
  if (match?.uuid) return match.uuid;

  const payload = {
    creditor: creditorUuid,
    reference,
    country: input.country || COUNTRY,
    language: input.language || LANG,
    companyName: input.companyName || undefined,
    firstName: input.firstName || undefined,
    lastName: input.lastName || undefined,
    companyNumber: input.companyNumber || undefined,
    street: input.street || undefined,
    houseNumber: input.houseNumber || undefined,
    postalCode: input.postalCode || undefined,
    city: input.city || undefined,
    telephone: input.telephone || undefined,
    email: input.email || undefined
  };
  const { payload: created } = await coRequest("/api/debtor", "POST", payload);
  const debtorUuid = created?.uuid || created?.debtor?.uuid;
  if (!debtorUuid) throw new Error("CollectOnline heeft geen debiteur-ID teruggegeven.");
  return debtorUuid;
}

function fileData(file) {
  return String(file.data).replace(/^data:[^,]+,/, "");
}

async function submitToCollectOnline({ creditor, debtor, invoice, docs }) {
  const creditorUuid = await resolveCreditor(creditor);
  const debtorUuid = await resolveDebtor(debtor, creditorUuid);
  const invoicePayload = {
    debtor: debtorUuid,
    reference: invoice.reference,
    date: invoice.date,
    dueDate: invoice.dueDate,
    amount: Number(invoice.amount),
    currency: invoice.currency || "EUR",
    creditor: creditorUuid,
    invoiceType: process.env.COLLECTONLINE_INVOICE_TYPE_UUID,
    description: invoice.description || undefined
    // The supplied API docs conflict: the description allows debtor OR dossier,
    // while the schema marks both required. We omit dossier pending CO confirmation.
  };
  const { payload: createdInvoice } = await coRequest("/api/invoice", "POST", invoicePayload);
  const dossierUuid =
    createdInvoice?.dossier?.uuid ||
    createdInvoice?.dossierUuid ||
    (typeof createdInvoice?.dossier === "string" ? createdInvoice.dossier : null);
  if (!dossierUuid) throw new Error("CollectOnline heeft geen dossier-ID teruggegeven.");

  for (const file of docs) {
    await coRequest(`/api/dossier/${encodeURIComponent(dossierUuid)}/attachment`, "POST", {
      filename: file.name,
      data: fileData(file),
      note: file.note || (file === invoice.file ? "Factuur" : "Bewijsstuk"),
      type: "document",
      visibility: "public"
    });
  }
  return { dossierUuid, invoiceUuid: createdInvoice?.uuid || null };
}

export default async function handler(req, res) {
  if (req.method === "GET") {
    return send(res, 200, {
      ok: true,
      configured: configured(),
      mode: configured() ? "collectonline" : "not-configured"
    });
  }
  if (req.method !== "POST") {
    res.setHeader("Allow", "GET, POST");
    return send(res, 405, { ok: false, error: "Methode niet toegestaan." });
  }
  const body = parseBody(req);
  let submission;
  try { submission = validateSubmission(body); }
  catch (error) { return send(res, 400, { ok: false, error: error.message }); }

  if (!configured()) {
    return send(res, 503, {
      ok: false,
      code: "COLLECTONLINE_NOT_CONFIGURED",
      error: "De intake is nog niet verbonden met CollectOnline. Deze testomgeving bewaart of verstuurt geen klantgegevens."
    });
  }

  try {
    const result = await submitToCollectOnline(submission);
    return send(res, 200, { ok: true, ...result });
  } catch (error) {
    // Do not return or log API keys or full upstream request bodies.
    console.error("CollectOnline intake failed", { status: error.status || null, message: error.message });
    return send(res, 502, {
      ok: false,
      code: "COLLECTONLINE_REQUEST_FAILED",
      error: "CollectOnline kon de aanvraag niet verwerken. Er is geen bevestiging van een dossier aangemaakt."
    });
  }
}
