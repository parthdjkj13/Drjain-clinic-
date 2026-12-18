// Dr. Jain's Clinic: reminder server (Vercel serverless function, no dependencies)
const crypto = require("crypto");
const E = process.env;
const RURL = E.KV_REST_API_URL || E.UPSTASH_REDIS_REST_URL;
const RTOK = E.KV_REST_API_TOKEN || E.UPSTASH_REDIS_REST_TOKEN;

const redis = async (...cmd) => {
  const r = await fetch(RURL, { method: "POST", headers: { Authorization: "Bearer " + RTOK }, body: JSON.stringify(cmd) });
  const j = await r.json();
  if (j.error) throw new Error(j.error);
  return j.result;
};
const b64 = (s) => Buffer.from(s).toString("base64url");
const sign = (s) => crypto.createHmac("sha256", E.SESSION_SECRET || "").update(s).digest("base64url");
const makeToken = () => { const p = b64(JSON.stringify({ exp: Date.now() + 7 * 864e5 })); return p + "." + sign(p); };
const okToken = (t) => {
  try {
    const [p, s] = String(t || "").split(".");
    const a = Buffer.from(sign(p)), b = Buffer.from(s || "");
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return false;
    return JSON.parse(Buffer.from(p, "base64url").toString()).exp > Date.now();
  } catch (e) { return false; }
};
const safeEq = (a, b) => { const x = Buffer.from(String(a)), y = Buffer.from(String(b)); return x.length === y.length && crypto.timingSafeEqual(x, y); };
const ist = (offsetDays = 0) => new Date(Date.now() + 19800000 + offsetDays * 864e5).toISOString().slice(0, 10);
const phoneE164 = (p) => { let n = String(p || "").replace(/\D/g, ""); if (n.length === 10) n = "91" + n; return n; };
const fmt = (d) => new Date(d + "T00:00:00Z").toLocaleDateString("en-GB", { day: "2-digit", month: "short", year: "numeric", timeZone: "UTC" }).replace(/ /g, "-");
const clean = (s) => String(s || "").replace(/\s+/g, " ").trim().slice(0, 200);

async function sendWA(r) {
  const to = phoneE164(r.phone);
  if (!/^\d{11,15}$/.test(to)) throw new Error("Invalid phone number");
  const res = await fetch("https://graph.facebook.com/v21.0/" + E.WA_PHONE_NUMBER_ID + "/messages", {
    method: "POST",
    headers: { Authorization: "Bearer " + E.WA_ACCESS_TOKEN, "Content-Type": "application/json" },
    body: JSON.stringify({
      messaging_product: "whatsapp", to, type: "template",
      template: {
        name: E.WA_TEMPLATE_NAME || "followup_reminder",
        language: { code: E.WA_TEMPLATE_LANG || "en" },
        components: [{ type: "body", parameters: [
          { type: "text", text: clean(r.name) || "Patient" },
          { type: "text", text: fmt(r.date) },
          { type: "text", text: clean(r.note) || "Please call us to book your visit." }
        ] }]
      }
    })
  });
  const j = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error((j.error && j.error.message) || "WhatsApp error " + res.status);
  return j;
}

async function runDue() {
  const flat = (await redis("HGETALL", "reminders")) || [];
  const t = ist(), old = ist(-7);
  let sent = 0, failed = 0;
  for (let i = 0; i < flat.length; i += 2) {
    const r = JSON.parse(flat[i + 1]);
    if (r.status !== "scheduled" || r.date > t) continue;
    if (r.date < old) r.status = "missed";
    else {
      try { await sendWA(r); r.status = "sent"; r.sentAt = Date.now(); r.error = ""; sent++; }
      catch (e) { r.tries = (r.tries || 0) + 1; r.error = e.message; if (r.tries >= 3) r.status = "failed"; failed++; }
    }
    await redis("HSET", "reminders", r.id, JSON.stringify(r));
  }
  return { sent, failed, date: t };
}

module.exports = async (req, res) => {
  const json = (c, o) => { res.setHeader("Cache-Control", "no-store"); res.status(c).json(o); };
  const r = (req.query || {}).r;
  try {
    if (r === "cron") {
      if (!E.CRON_SECRET || req.headers.authorization !== "Bearer " + E.CRON_SECRET) return json(401, { error: "unauthorized" });
      return json(200, await runDue());
    }
    const b = req.body && typeof req.body === "object" ? req.body : {};
    if (r === "login") {
      if (req.method !== "POST") return json(405, { error: "POST only" });
      const ok = E.ALLOWED_EMAIL && E.APP_PASSWORD && E.SESSION_SECRET &&
        safeEq(String(b.email || "").trim().toLowerCase(), String(E.ALLOWED_EMAIL).trim().toLowerCase()) &&
        safeEq(b.password || "", E.APP_PASSWORD);
      return ok ? json(200, { token: makeToken() }) : json(401, { error: "Wrong email or password" });
    }
    if (!okToken((req.headers.authorization || "").replace(/^Bearer /, ""))) return json(401, { error: "Not signed in" });
    if (r === "list") {
      const flat = (await redis("HGETALL", "reminders")) || [];
      const out = [];
      for (let i = 0; i < flat.length; i += 2) out.push(JSON.parse(flat[i + 1]));
      return json(200, { reminders: out });
    }
    if (r === "save") {
      if (!b.id || !/^\d{4}-\d{2}-\d{2}$/.test(b.date || "")) return json(400, { error: "Missing patient or date" });
      if (!/^\d{11,15}$/.test(phoneE164(b.phone))) return json(400, { error: "Invalid mobile number" });
      const rec = { id: String(b.id), name: clean(b.name), phone: phoneE164(b.phone), date: b.date, note: clean(b.note), status: "scheduled", tries: 0, error: "", updated: Date.now() };
      await redis("HSET", "reminders", rec.id, JSON.stringify(rec));
      return json(200, { ok: true });
    }
    if (r === "delete") {
      if (b.id) await redis("HDEL", "reminders", String(b.id));
      return json(200, { ok: true });
    }
    if (r === "test") {
      await sendWA({ name: "Test", phone: b.phone, date: ist(), note: "This is a test message from Dr. Jain's Clinic." });
      return json(200, { ok: true });
    }
    return json(404, { error: "Not found" });
  } catch (e) { return json(500, { error: e.message }); }
};
