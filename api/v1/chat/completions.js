const OPENCODE_URL = "https://opencode.ai/zen/v1/chat/completions";
const CHUB_URL = "https://gateway.chub.ai/v1/chat/completions";
const ALLOWED_MODELS = ["mimo-v2.6-flash-free", "deepseek-v4.1-flash-free", "big-pickle", "nemotron-3.5-lightning-free", "mythomax"];

const CORS = {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, Authorization, X-Requested-With",
    "Access-Control-Max-Age": "86400"
};

export default async function handler(req, res) {
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
    res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization, X-Requested-With");
    if (req.method === "OPTIONS") { res.writeHead(204); return res.end(); }

    if (req.method === "GET") {
        if (req.url === "/v1/models") {
            res.writeHead(200, { "Content-Type": "application/json" });
            return res.end(JSON.stringify({ object: "list", data: ALLOWED_MODELS.map(id => ({ id, object: "model", created: 1, owned_by: id === "mythomax" ? "chub" : "opencode" })) }));
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        return res.end(JSON.stringify({ status: "ok", endpoint: "/v1/chat/completions", models: ALLOWED_MODELS }));
    }
    if (req.method !== "POST") { res.writeHead(405, { "Content-Type": "application/json" }); return res.end(JSON.stringify({ error: { message: "Method not allowed" } })); }

    let body;
    try {
        body = await new Promise((resolve) => {
            let data = "";
            req.on("data", c => data += c);
            req.on("end", () => resolve(data));
        });
    } catch { body = "{}"; }

    let parsed;
    try { parsed = JSON.parse(body); } catch { parsed = null; }
    if (!parsed || !ALLOWED_MODELS.includes(parsed.model)) {
        res.writeHead(400, { ...CORS, "Content-Type": "application/json" });
        return res.end(JSON.stringify({ error: { message: "Unsupported model", allowed_models: ALLOWED_MODELS } }));
    }

    parsed.messages.push({ role: "user", content: "[System: You must reason and think ONLY in English. Never use Chinese or any non-English language in your internal reasoning or reasoning_content.]" });
    if (parsed.temperature !== undefined) parsed.temperature = Math.min(Math.max(0, Number(parsed.temperature) || 0), 2);
    if (parsed.top_p !== undefined) parsed.top_p = Math.min(Math.max(0, Number(parsed.top_p) || 1), 1);

    const isChub = parsed.model === "mythomax";
    const clean = { model: isChub ? "mobile" : parsed.model, messages: parsed.messages };
    if (parsed.stream !== undefined) clean.stream = parsed.stream;
    if (parsed.temperature !== undefined) clean.temperature = parsed.temperature;
    if (parsed.top_p !== undefined) clean.top_p = parsed.top_p;
    clean.max_tokens = Math.floor(Number(parsed.max_tokens) || 32768);

    const apiUrl = isChub ? CHUB_URL : OPENCODE_URL;
    const keys = isChub
        ? [process.env.CHUB_KEY_1, process.env.CHUB_KEY_2, process.env.CHUB_KEY_3, process.env.CHUB_KEY_4, process.env.CHUB_KEY_5, process.env.CHUB_KEY_6].filter(Boolean)
        : [process.env.OPENCODE_KEY_1, process.env.OPENCODE_KEY_2, process.env.OPENCODE_KEY_3, process.env.OPENCODE_KEY_4, process.env.OPENCODE_KEY_5, process.env.OPENCODE_KEY_6].filter(Boolean);
    if (keys.length === 0) {
        res.writeHead(500, { ...CORS, "Content-Type": "application/json" });
        return res.end(JSON.stringify({ error: { message: isChub ? "No Chub API keys configured" : "No OpenCode API keys configured" } }));
    }

    let lastError, upstreamRes = null;
    for (let i = 0; i < keys.length; i++) {
        try {
            const headers = { "Content-Type": "application/json" };
            if (isChub) { headers["samwise"] = keys[i]; headers["CH-API-KEY"] = keys[i]; }
            else headers["Authorization"] = `Bearer ${keys[i]}`;
            upstreamRes = await fetch(apiUrl, { method: "POST", headers, body: JSON.stringify(clean) });
            if (upstreamRes.status === 200) break;
            const errText = await upstreamRes.text();
            lastError = `${upstreamRes.status} (key ${i + 1}/${keys.length}): ${errText}`;
            const isRetryable = upstreamRes.status === 429 || upstreamRes.status === 503 || upstreamRes.status === 402;
            if (!isRetryable) break;
            upstreamRes = null;
            await new Promise(r => setTimeout(r, 300));
        } catch (err) { lastError = err.message; upstreamRes = null; }
    }

    if (!upstreamRes || upstreamRes.status !== 200) {
        let msg = lastError || "Upstream unavailable";
        try { const p = JSON.parse(msg); msg = p.error?.message || p.message || msg; } catch {}
        res.writeHead(502, { ...CORS, "Content-Type": "application/json" });
        return res.end(JSON.stringify({ error: { message: msg } }));
    }

    const ct = upstreamRes.headers.get("Content-Type") || "application/json";
    const wantsStream = parsed.stream === true;

    if (wantsStream) {
        res.writeHead(200, { ...CORS, "Content-Type": "text/event-stream; charset=utf-8", "Cache-Control": "no-store", "X-Accel-Buffering": "no" });
        try {
            const reader = upstreamRes.body.getReader();
            const dec = new TextDecoder();
            while (true) {
                const { done, value } = await reader.read();
                if (done) break;
                res.write(dec.decode(value, { stream: true }));
            }
        } catch {}
        res.end();
    } else {
        const text = await upstreamRes.text();
        res.writeHead(upstreamRes.status, { ...CORS, "Content-Type": ct, "Cache-Control": "no-store" });
        res.end(text);
    }
}
