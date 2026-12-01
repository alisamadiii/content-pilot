import { eq } from 'drizzle-orm';
import { db } from '@/db';
import { previewSession } from '@/db/schema';
import { imageFromBytes, MCP_IMAGE_MAX_BYTES } from '@/mcp/fetch-image';
import { saveImageToSession } from '@/mcp/tools/write';
import { verifyUploadToken } from '@/mcp/upload-token';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const escapeHtml = (value: string) =>
  value.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

const page = (body: string) =>
  new Response(
    `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>Upload image</title>
<style>
:root{color-scheme:light dark;--bg:#faf9f7;--card:#fff;--ink:#1d1b18;--dim:#6b665e;--line:#e6e2db;--coral:#fc8464}
@media (prefers-color-scheme:dark){:root{--bg:#141311;--card:#1c1a17;--ink:#f3f1ed;--dim:#a29c92;--line:#2e2b27}}
*{box-sizing:border-box}body{margin:0;min-height:100vh;display:grid;place-items:center;background:var(--bg);color:var(--ink);font:14px/1.5 system-ui,-apple-system,sans-serif;padding:16px}
.card{width:100%;max-width:440px;background:var(--card);border:1px solid var(--line);border-radius:10px;padding:24px}
h1{font-size:20px;font-weight:600;margin:0 0 4px}p{margin:0;color:var(--dim)}code{font-size:13px;word-break:break-all;color:var(--ink)}
label{margin-top:16px;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:6px;min-height:160px;border:1px dashed var(--line);border-radius:10px;cursor:pointer;text-align:center;padding:16px;color:var(--dim)}
label.over{border-color:var(--coral)}img{max-width:100%;max-height:220px;border-radius:6px}
input{display:none}button{margin-top:16px;width:100%;height:36px;border:0;border-radius:6px;background:var(--coral);color:#1d1b18;font:inherit;font-weight:600;cursor:pointer}
button:disabled{opacity:.5;cursor:default}.msg{margin-top:12px;color:var(--ink)}.err{color:#d6453d}
</style></head><body><div class="card">${body}</div></body></html>`,
    { headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'x-frame-options': 'DENY' } }
  );

const expired = () =>
  page('<h1>This link has expired</h1><p>Go back to the chat and ask the AI for a new upload link.</p>');

/** The upload page Claude users get from upload_image (no chat attachment support). */
export const GET = async (_request: Request, { params }: { params: Promise<{ token: string }> }) => {
  const { token } = await params;
  const payload = verifyUploadToken(token);
  if (!payload) return expired();
  return page(`<h1>Upload image</h1>
<p>Saves to <code>${escapeHtml(payload.path)}</code> in your live preview. Nothing goes live until you publish.</p>
<label id="drop"><span id="hint">Drop a photo here or click to choose<br>JPG, PNG, WebP or GIF, up to 10 MB</span><img id="thumb" hidden alt=""><input id="file" type="file" accept="image/jpeg,image/png,image/webp,image/gif"></label>
<button id="send" disabled>Upload</button><p class="msg" id="msg"></p>
<script>
const file=document.getElementById('file'),drop=document.getElementById('drop'),send=document.getElementById('send'),msg=document.getElementById('msg'),thumb=document.getElementById('thumb'),hint=document.getElementById('hint');let chosen=null;
const pick=f=>{if(!f)return;chosen=f;thumb.src=URL.createObjectURL(f);thumb.hidden=false;hint.textContent=f.name;send.disabled=false;msg.textContent='';};
file.onchange=()=>pick(file.files[0]);
drop.ondragover=e=>{e.preventDefault();drop.classList.add('over')};drop.ondragleave=()=>drop.classList.remove('over');
drop.ondrop=e=>{e.preventDefault();drop.classList.remove('over');pick(e.dataTransfer.files[0])};
send.onclick=async()=>{if(!chosen)return;send.disabled=true;msg.className='msg';msg.textContent='Uploading...';
try{const r=await fetch(location.pathname,{method:'POST',body:chosen});const j=await r.json();
if(!r.ok)throw new Error(j.error||'Upload failed.');msg.textContent='Done. Saved as '+j.path+'. Go back to the chat and say it is uploaded.';}
catch(e){msg.className='msg err';msg.textContent=e.message;send.disabled=false;}};
</script>`);
};

/** Raw image body (the page posts the File directly). Token = authorization. */
export const POST = async (request: Request, { params }: { params: Promise<{ token: string }> }) => {
  const { token } = await params;
  const payload = verifyUploadToken(token);
  if (!payload) return Response.json({ error: 'This link has expired. Ask the AI for a new one.' }, { status: 401 });
  const declared = Number(request.headers.get('content-length') ?? 0);
  if (declared > MCP_IMAGE_MAX_BYTES) {
    return Response.json({ error: 'The image is larger than 10 MB. Use a smaller image.' }, { status: 413 });
  }
  const bytes = new Uint8Array(await request.arrayBuffer());
  let image;
  try {
    image = imageFromBytes(bytes);
  } catch (error) {
    return Response.json({ error: error instanceof Error ? error.message : 'Not an image.' }, { status: 415 });
  }

  const [session] = await db.select().from(previewSession).where(eq(previewSession.id, payload.sid)).limit(1);
  if (!session || session.status !== 'ready' || !session.port) {
    return Response.json(
      { error: 'The preview is not running. Go back to the chat and ask the AI to open the preview again.' },
      { status: 409 }
    );
  }
  const result = await saveImageToSession(session, payload.client, {
    path: payload.path,
    image,
    summary: payload.summary,
  });
  const structured = (result.structuredContent ?? {}) as Record<string, unknown>;
  if (result.isError) {
    const text = result.content[0]?.type === 'text' ? result.content[0].text : 'Upload failed.';
    return Response.json({ error: text }, { status: 422 });
  }
  return Response.json({ ok: true, path: structured.path ?? payload.path, replaced: structured.replaced ?? false });
};
