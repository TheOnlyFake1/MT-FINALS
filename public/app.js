const MODEL_METRICS = [
  { id: "guitar", title: "M1 Guitar", precision: 0.959, recall: 0.960, f1: 0.959, map50: 0.982, map5095: 0.868 },
  { id: "battery", title: "M2 Battery", precision: 0.856, recall: 0.673, f1: 0.738, map50: 0.762, map5095: 0.536 },
  { id: "box", title: "M3 Box", precision: 0.742, recall: 0.562, f1: 0.640, map50: 0.658, map5095: 0.455 }
];

const MODEL_INFO = {
  guitar: { name: "M1 — Guitar Detector", classId: 0, label: "guitar", desc: "YOLO11n fine-tuned one-class detector for guitars.", limits: "Best with clear lighting; partial occlusion reduces score." },
  battery: { name: "M2 — Battery Detector", classId: 0, label: "battery", desc: "YOLO11n fine-tuned one-class detector for batteries.", limits: "Very small batteries far from camera may be missed." },
  box: { name: "M3 — Box Detector", classId: 0, label: "box", desc: "YOLO11n fine-tuned one-class detector for boxes.", limits: "Overlapping stacked boxes may merge or lower IoU." }
};

const CLASS_COLORS = { guitar: "#0f766e", battery: "#d97706", box: "#2563eb" };
const ALLOWED_TYPES = ["image/jpeg", "image/png", "image/webp"];
const MAX_FILE_BYTES = 15 * 1024 * 1024;
const IOU_THRESHOLD = 0.45;

if (window.ort) {
  ort.env.wasm.wasmPaths = "/vendor/";
  ort.env.wasm.numThreads = 1;
}

let sb = null;
let currentUser = null;
let currentProfile = null;
let models = [];
let sessions = {};
let authMode = "login";
let historyCache = [];
let lastSingleState = null;
let cameraStream = null;
let cameraRunning = false;

const $ = (id) => document.getElementById(id);

function showAlert(msg, isWarn = false) {
  const el = $("global-alert");
  if (!msg) { el.classList.add("hidden"); return; }
  el.textContent = msg;
  el.className = "alert" + (isWarn ? " warn" : "");
}

function setMsg(id, text, kind = "") {
  const el = $(id);
  el.textContent = text || "";
  el.className = "msg" + (kind ? " " + kind : "");
}

// ---------- Init ----------
async function init() {
  bindUI();
  renderPerformance();
  try {
    const [mRes, cRes] = await Promise.all([fetch("/api/models"), fetch("/api/config")]);
    if (!mRes.ok) throw new Error("Could not load /api/models");
    models = await mRes.json();
    populateModels();

    const cfg = cRes.ok ? await cRes.json() : {};
    if (!cfg.supabaseUrl || !cfg.supabaseAnonKey) {
      setMsg("auth-msg", "Supabase env vars missing. Add SUPABASE_URL and SUPABASE_ANON_KEY in Vercel Settings.", "err");
      return;
    }
    sb = window.supabase.createClient(cfg.supabaseUrl, cfg.supabaseAnonKey);

    const { data: { session } } = await sb.auth.getSession();
    if (session?.user) await onSignedIn(session.user);
    sb.auth.onAuthStateChange(async (_evt, sess) => {
      if (sess?.user) await onSignedIn(sess.user);
      else onSignedOut();
    });
  } catch (err) {
    setMsg("auth-msg", err.message, "err");
  }
}

function populateModels() {
  const sel = $("model-select");
  sel.innerHTML = models.map((m) => `<option value="${m.id}">${m.title} (${m.labels.join(", ")})</option>`).join("")
    + `<option value="all">All listed detectors</option>`;
  $("kpi-models").textContent = models.length;

  const cards = models.map((m) => {
    const info = MODEL_INFO[m.id] || { name: m.title, classId: 0, label: m.labels[0], desc: "", limits: "" };
    return `<div class="card">
      <h3>${info.name}</h3>
      <p class="small">${info.desc}</p>
      <p class="small muted">Class ID: <code>${info.classId}</code> · Label: <strong>${info.label}</strong> · Input: ${m.size}×${m.size}</p>
      <p class="tiny muted">Limitations: ${info.limits}</p>
    </div>`;
  }).join("");
  $("dash-models").innerHTML = cards;
  $("model-info-grid").innerHTML = cards;
}

async function onSignedIn(user) {
  currentUser = user;
  const { data: prof } = await sb.from("profiles").select("*").eq("id", user.id).single();
  currentProfile = prof || { id: user.id, email: user.email, role: "user", status: "active" };
  if (currentProfile.status === "disabled") {
    await sb.auth.signOut();
    setMsg("auth-msg", "Your account has been disabled by an administrator.", "err");
    return;
  }
  $("auth-screen").classList.add("hidden");
  $("app-shell").classList.remove("hidden");
  $("user-email").textContent = currentProfile.email;
  $("role-badge").textContent = currentProfile.role;
  $("nav-admin").classList.toggle("hidden", currentProfile.role !== "admin");
  await loadHistory();
}

function onSignedOut() {
  stopCamera();
  currentUser = null;
  currentProfile = null;
  $("app-shell").classList.add("hidden");
  $("auth-screen").classList.remove("hidden");
}

function bindUI() {
  $("tab-login").onclick = () => {
    authMode = "login";
    $("tab-login").classList.add("active");
    $("tab-register").classList.remove("active");
    $("name-group").classList.add("hidden");
    $("auth-submit").textContent = "Log In";
    setMsg("auth-msg", "");
  };
  $("tab-register").onclick = () => {
    authMode = "register";
    $("tab-register").classList.add("active");
    $("tab-login").classList.remove("active");
    $("name-group").classList.remove("hidden");
    $("auth-submit").textContent = "Create Account";
    setMsg("auth-msg", "");
  };

  $("auth-form").onsubmit = async (e) => {
    e.preventDefault();
    if (!sb) return setMsg("auth-msg", "Database not configured.", "err");
    const email = $("auth-email").value.trim();
    const password = $("auth-password").value;
    const fullName = $("auth-name").value.trim();
    setMsg("auth-msg", "Please wait...");
    try {
      if (authMode === "login") {
        const { error } = await sb.auth.signInWithPassword({ email, password });
        if (error) throw error;
      } else {
        const { error } = await sb.auth.signUp({ email, password, options: { data: { full_name: fullName } } });
        if (error) throw error;
        setMsg("auth-msg", "Account created! You can log in now (or verify email if enabled).", "ok");
      }
    } catch (err) {
      setMsg("auth-msg", err.message, "err");
    }
  };

  $("btn-logout").onclick = () => sb && sb.auth.signOut();

  document.querySelectorAll(".nav-btn").forEach((btn) => {
    btn.onclick = () => switchView(btn.dataset.view);
  });

  $("mode-select").onchange = (e) => {
    const mode = e.target.value;
    stopCamera();
    $("panel-upload").classList.toggle("hidden", mode !== "upload");
    $("panel-batch").classList.toggle("hidden", mode !== "batch");
    $("panel-camera").classList.toggle("hidden", mode !== "camera");
    $("single-stage").classList.toggle("hidden", mode === "batch");
    $("batch-results").classList.toggle("hidden", mode !== "batch");
    $("single-actions").classList.toggle("hidden", mode === "batch");
    $("no-object-banner").classList.add("hidden");
  };

  $("threshold-slider").oninput = () => {
    $("threshold-val").textContent = $("threshold-slider").value + "%";
    if (lastSingleState && $("mode-select").value === "upload") {
      renderSingleFromCache();
    }
  };

  $("btn-run-single").onclick = runSingleDetection;
  $("btn-run-batch").onclick = runBatchDetection;
  $("btn-cam-start").onclick = startCamera;
  $("btn-cam-stop").onclick = stopCamera;
  $("btn-cam-save").onclick = saveCameraFrame;

  $("btn-download-png").onclick = () => {
    const c = $("result-canvas");
    const a = document.createElement("a");
    a.href = c.toDataURL("image/png");
    a.download = `${$("model-select").value}_detected.png`;
    a.click();
  };

  $("btn-open-feedback").onclick = () => {
    if (!lastSingleState?.detectionId) return;
    openFeedbackModal(lastSingleState.detectionId);
  };
  $("btn-fb-close").onclick = () => $("feedback-modal").classList.add("hidden");
  $("feedback-form").onsubmit = submitFeedback;

  $("btn-refresh-history").onclick = renderHistory;
  $("filter-search").oninput = renderHistory;
  $("filter-model").onchange = renderHistory;
  $("filter-class").onchange = renderHistory;
  $("filter-date").onchange = renderHistory;
  $("btn-export-csv").onclick = exportCSV;
  $("btn-print-pdf").onclick = () => window.print();
}

function switchView(name) {
  if (name !== "detect") stopCamera();
  showAlert("");
  document.querySelectorAll(".nav-btn").forEach((b) => b.classList.toggle("active", b.dataset.view === name));
  document.querySelectorAll(".view").forEach((v) => v.classList.add("hidden"));
  $(`view-${name}`).classList.remove("hidden");
  if (name === "history" || name === "dashboard" || name === "analytics") loadHistory();
  if (name === "admin") loadAdminUsers();
}

async function getSession(model) {
  if (!sessions[model.id]) {
    sessions[model.id] = await ort.InferenceSession.create(model.file, { executionProviders: ["wasm"] });
  }
  return sessions[model.id];
}

function prepareTensor(source, size) {
  const w = source.videoWidth || source.naturalWidth || source.width;
  const h = source.videoHeight || source.naturalHeight || source.height;
  const scale = Math.min(size / w, size / h);
  const nw = Math.round(w * scale);
  const nh = Math.round(h * scale);
  const padX = Math.floor((size - nw) / 2);
  const padY = Math.floor((size - nh) / 2);

  const off = document.createElement("canvas");
  off.width = size;
  off.height = size;
  const ctx = off.getContext("2d");
  ctx.fillStyle = "#727272";
  ctx.fillRect(0, 0, size, size);
  ctx.drawImage(source, padX, padY, nw, nh);

  const data = ctx.getImageData(0, 0, size, size).data;
  const plane = size * size;
  const floatData = new Float32Array(3 * plane);
  for (let i = 0; i < plane; i++) {
    floatData[i] = data[i * 4] / 255;
    floatData[i + plane] = data[i * 4 + 1] / 255;
    floatData[i + 2 * plane] = data[i * 4 + 2] / 255;
  }
  return { tensor: new ort.Tensor("float32", floatData, [1, 3, size, size]), scale, padX, padY, origW: w, origH: h };
}

function iou(a, b) {
  const x1 = Math.max(a.x1, b.x1), y1 = Math.max(a.y1, b.y1);
  const x2 = Math.min(a.x2, b.x2), y2 = Math.min(a.y2, b.y2);
  const inter = Math.max(0, x2 - x1) * Math.max(0, y2 - y1);
  const areaA = Math.max(0, a.x2 - a.x1) * Math.max(0, a.y2 - a.y1);
  const areaB = Math.max(0, b.x2 - b.x1) * Math.max(0, b.y2 - b.y1);
  return inter / (areaA + areaB - inter + 1e-6);
}

function nms(boxes, iouThr = IOU_THRESHOLD) {
  const sorted = [...boxes].sort((a, b) => b.score - a.score);
  const keep = [];
  for (const box of sorted) {
    if (!keep.some((k) => k.label === box.label && iou(k, box) > iouThr)) keep.push(box);
  }
  return keep;
}

async function runModelsOnSource(source, selectedId) {
  const targets = selectedId === "all" ? models : models.filter((m) => m.id === selectedId);
  const allRaw = [];
  const t0 = performance.now();
  for (const model of targets) {
    const session = await getSession(model);
    const prep = prepareTensor(source, model.size);
    const out = await session.run({ [session.inputNames[0]]: prep.tensor });
    const tensor = out[session.outputNames[0]];
    const [, channels, anchors] = tensor.dims;
    const d = tensor.data;
    const numClasses = channels - 4;

    for (let i = 0; i < anchors; i++) {
      let bestScore = 0, bestCls = 0;
      for (let c = 0; c < numClasses; c++) {
        const s = d[(4 + c) * anchors + i];
        if (s > bestScore) { bestScore = s; bestCls = c; }
      }
      if (bestScore < 0.05) continue;
      const cx = d[0 * anchors + i], cy = d[1 * anchors + i];
      const bw = d[2 * anchors + i], bh = d[3 * anchors + i];
      allRaw.push({
        modelId: model.id,
        label: model.labels[bestCls] || `class_${bestCls}`,
        score: bestScore,
        x1: Math.max(0, (cx - bw / 2 - prep.padX) / prep.scale),
        y1: Math.max(0, (cy - bh / 2 - prep.padY) / prep.scale),
        x2: Math.min(prep.origW, (cx + bw / 2 - prep.padX) / prep.scale),
        y2: Math.min(prep.origH, (cy + bh / 2 - prep.padY) / prep.scale)
      });
    }
  }
  const ms = Math.round((performance.now() - t0) * 10) / 10;
  return { rawDetections: nms(allRaw), inferenceMs: ms };
}

function drawBoxes(canvas, source, detections) {
  const w = source.videoWidth || source.naturalWidth || source.width;
  const h = source.videoHeight || source.naturalHeight || source.height;
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext("2d");
  ctx.drawImage(source, 0, 0, w, h);
  const lw = Math.max(2, Math.round(w / 240));
  const fs = Math.max(12, Math.round(w / 42));
  ctx.font = `bold ${fs}px system-ui, sans-serif`;

  for (const b of detections) {
    const color = CLASS_COLORS[b.label] || "#0f766e";
    ctx.strokeStyle = color;
    ctx.lineWidth = lw;
    ctx.strokeRect(b.x1, b.y1, b.x2 - b.x1, b.y2 - b.y1);
    const txt = `${b.label} ${Math.round(b.score * 100)}%`;
    const tw = ctx.measureText(txt).width + 10;
    const th = fs + 8;
    const ty = Math.max(0, b.y1 - th);
    ctx.fillStyle = color;
    ctx.fillRect(b.x1, ty, tw, th);
    ctx.fillStyle = "#fff";
    ctx.fillText(txt, b.x1 + 5, ty + fs);
  }
}

function countClasses(detections) {
  const counts = {};
  for (const d of detections) counts[d.label] = (counts[d.label] || 0) + 1;
  return counts;
}

function validateFile(file) {
  if (!file) return "Please select an image file first.";
  if (!ALLOWED_TYPES.includes(file.type)) return `Unsupported file type: ${file.name}. Use JPG, PNG, or WebP.`;
  if (file.size > MAX_FILE_BYTES) return `File too large: ${file.name} (max 15 MB).`;
  return null;
}

function loadImage(file) {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => { URL.revokeObjectURL(url); resolve(img); };
    img.onerror = () => { URL.revokeObjectURL(url); reject(new Error(`Could not read image: ${file.name}`)); };
    img.src = url;
  });
}

async function saveDetectionRecord({ modelId, sourceType, imageName, threshold, inferenceMs, detections }) {
  if (!sb || !currentUser) return null;
  const counts = countClasses(detections);
  const { data, error } = await sb.from("detections").insert({
    user_id: currentUser.id,
    model_id: modelId,
    source_type: sourceType,
    image_name: imageName,
    confidence_threshold: threshold,
    inference_time_ms: inferenceMs,
    total_objects: detections.length,
    class_counts: counts,
    boxes: detections
  }).select("id").single();
  if (error) {
    showAlert("Saved locally, but database save failed: " + error.message);
    return null;
  }
  return data?.id || null;
}

function renderStats(detections, ms) {
  $("inference-ms").textContent = `${ms} ms`;
  $("object-total").textContent = detections.length;
  $("no-object-banner").classList.toggle("hidden", detections.length > 0);
  const counts = countClasses(detections);
  $("class-counts").innerHTML = Object.entries(counts)
    .map(([k, v]) => `<span class="pill">${k}: ${v}</span>`).join("");
  $("box-list").innerHTML = detections
    .map((b) => `<div class="box-item"><span><strong>${b.label}</strong> (${b.modelId})</span><span>${Math.round(b.score * 100)}%</span></div>`)
    .join("");
}

function renderSingleFromCache() {
  if (!lastSingleState) return;
  const thr = Number($("threshold-slider").value) / 100;
  const filtered = lastSingleState.rawDetections.filter((b) => b.score >= thr);
  drawBoxes($("result-canvas"), lastSingleState.img, filtered);
  renderStats(filtered, lastSingleState.inferenceMs);
}

async function runSingleDetection() {
  const file = $("single-file").files[0];
  const err = validateFile(file);
  if (err) return setMsg("detect-status", err, "err");
  const modelId = $("model-select").value;
  const thr = Number($("threshold-slider").value) / 100;
  setMsg("detect-status", "Running detection...");
  $("btn-run-single").disabled = true;
  try {
    const img = await loadImage(file);
    const { rawDetections, inferenceMs } = await runModelsOnSource(img, modelId);
    const filtered = rawDetections.filter((b) => b.score >= thr);
    drawBoxes($("result-canvas"), img, filtered);
    renderStats(filtered, inferenceMs);
    const detectionId = await saveDetectionRecord({
      modelId, sourceType: "upload", imageName: file.name, threshold: thr, inferenceMs, detections: filtered
    });
    lastSingleState = { img, rawDetections, modelId, fileName: file.name, inferenceMs, detectionId };
    $("btn-download-png").disabled = false;
    $("btn-open-feedback").disabled = !detectionId;
    setMsg("detect-status", "Detection complete & saved.", "ok");
  } catch (e) {
    setMsg("detect-status", "Detection failed: " + e.message, "err");
  } finally {
    $("btn-run-single").disabled = false;
  }
}

async function runBatchDetection() {
  const files = Array.from($("batch-files").files);
  if (files.length < 2) return setMsg("detect-status", "Select at least 2 images for batch detection.", "err");
  const modelId = $("model-select").value;
  const thr = Number($("threshold-slider").value) / 100;
  $("batch-results").innerHTML = "";
  setMsg("detect-status", `Processing ${files.length} images...`);
  $("btn-run-batch").disabled = true;
  let totalMs = 0, totalObj = 0;

  try {
    for (const file of files) {
      const err = validateFile(file);
      const card = document.createElement("div");
      card.className = "batch-item";
      if (err) {
        card.innerHTML = `<p class="msg err">${err}</p>`;
        $("batch-results").appendChild(card);
        continue;
      }
      const img = await loadImage(file);
      const { rawDetections, inferenceMs } = await runModelsOnSource(img, modelId);
      const filtered = rawDetections.filter((b) => b.score >= thr);
      totalMs += inferenceMs;
      totalObj += filtered.length;
      const c = document.createElement("canvas");
      drawBoxes(c, img, filtered);
      const counts = countClasses(filtered);
      const summary = filtered.length
        ? Object.entries(counts).map(([k, v]) => `${k}: ${v}`).join(", ")
        : "No object detected";
      card.innerHTML = `<div class="small"><strong>${file.name}</strong> · ${inferenceMs} ms</div>`;
      card.appendChild(c);
      card.insertAdjacentHTML("beforeend", `<div class="small muted">${summary}</div>`);
      $("batch-results").appendChild(card);
      await saveDetectionRecord({ modelId, sourceType: "batch", imageName: file.name, threshold: thr, inferenceMs, detections: filtered });
    }
    $("inference-ms").textContent = `${Math.round(totalMs)} ms total`;
    $("object-total").textContent = totalObj;
    setMsg("detect-status", `Batch complete (${files.length} images saved).`, "ok");
  } catch (e) {
    setMsg("detect-status", "Batch error: " + e.message, "err");
  } finally {
    $("btn-run-batch").disabled = false;
  }
}

async function startCamera() {
  if (!navigator.mediaDevices?.getUserMedia) {
    return setMsg("detect-status", "Camera API is unavailable on this browser/device.", "err");
  }
  try {
    cameraStream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: "environment" }, audio: false });
    const v = $("camera-video");
    v.srcObject = cameraStream;
    await v.play();
    cameraRunning = true;
    $("btn-cam-start").disabled = true;
    $("btn-cam-stop").disabled = false;
    $("btn-cam-save").disabled = false;
    setMsg("detect-status", "Camera active. Live detection running.", "ok");
    loopCamera();
  } catch (e) {
    setMsg("detect-status", "Camera denied or unavailable: " + e.message, "err");
  }
}

async function loopCamera() {
  const v = $("camera-video");
  while (cameraRunning) {
    if (v.readyState >= 2) {
      const modelId = $("model-select").value;
      const thr = Number($("threshold-slider").value) / 100;
      const { rawDetections, inferenceMs } = await runModelsOnSource(v, modelId);
      const filtered = rawDetections.filter((b) => b.score >= thr);
      drawBoxes($("result-canvas"), v, filtered);
      renderStats(filtered, inferenceMs);
      lastSingleState = { img: v, rawDetections, modelId, fileName: "camera_frame.png", inferenceMs, detectionId: null };
      $("btn-download-png").disabled = false;
    }
    await new Promise((r) => setTimeout(r, 120));
  }
}

function stopCamera() {
  cameraRunning = false;
  if (cameraStream) {
    cameraStream.getTracks().forEach((t) => t.stop());
    cameraStream = null;
  }
  $("btn-cam-start").disabled = false;
  $("btn-cam-stop").disabled = true;
  $("btn-cam-save").disabled = true;
}

async function saveCameraFrame() {
  if (!lastSingleState) return;
  const thr = Number($("threshold-slider").value) / 100;
  const filtered = lastSingleState.rawDetections.filter((b) => b.score >= thr);
  const id = await saveDetectionRecord({
    modelId: lastSingleState.modelId, sourceType: "camera", imageName: `camera_${Date.now()}.png`,
    threshold: thr, inferenceMs: lastSingleState.inferenceMs, detections: filtered
  });
  if (id) {
    lastSingleState.detectionId = id;
    $("btn-open-feedback").disabled = false;
    setMsg("detect-status", "Camera frame result saved to history.", "ok");
  }
}

async function loadHistory() {
  if (!sb || !currentUser) return;
  const { data, error } = await sb.from("detections").select("*").order("created_at", { ascending: false }).limit(200);
  if (error) return showAlert("Failed to load history: " + error.message);
  historyCache = data || [];
  updateDashboard();
  renderHistory();
  await renderAnalytics();
}

function updateDashboard() {
  const runs = historyCache.length;
  const objs = historyCache.reduce((s, r) => s + (r.total_objects || 0), 0);
  const avgMs = runs ? Math.round(historyCache.reduce((s, r) => s + Number(r.inference_time_ms || 0), 0) / runs) : 0;
  $("kpi-runs").textContent = runs;
  $("kpi-objects").textContent = objs;
  $("kpi-time").textContent = `${avgMs} ms`;

  const recent = historyCache.slice(0, 5);
  $("dash-recent").innerHTML = recent.length
    ? `<table><thead><tr><th>Date</th><th>Model</th><th>Image</th><th>Objects</th><th>Time</th></tr></thead><tbody>`
      + recent.map((r) => `<tr><td>${new Date(r.created_at).toLocaleString()}</td><td>${r.model_id}</td><td>${r.image_name || "-"}</td><td>${r.total_objects}</td><td>${r.inference_time_ms} ms</td></tr>`).join("")
      + `</tbody></table>`
    : `<p class="muted small">No saved detections yet. Go to Detect to run your first scan.</p>`;
}

function getFilteredHistory() {
  const q = $("filter-search").value.trim().toLowerCase();
  const model = $("filter-model").value;
  const cls = $("filter-class").value;
  const date = $("filter-date").value;
  return historyCache.filter((r) => {
    if (q && !(r.image_name || "").toLowerCase().includes(q)) return false;
    if (model && r.model_id !== model) return false;
    if (cls && !(r.class_counts && Number(r.class_counts[cls]) > 0)) return false;
    if (date && !r.created_at.startsWith(date)) return false;
    return true;
  });
}

function renderHistory() {
  const rows = getFilteredHistory();
  $("history-body").innerHTML = rows.length
    ? rows.map((r) => {
        const clsStr = Object.entries(r.class_counts || {}).map(([k, v]) => `${k}:${v}`).join(", ") || "0";
        return `<tr>
          <td>${new Date(r.created_at).toLocaleString()}</td>
          <td>${r.model_id}</td>
          <td>${r.source_type}</td>
          <td>${r.image_name || "-"}</td>
          <td>${Math.round(Number(r.confidence_threshold) * 100)}%</td>
          <td>${r.total_objects} (${clsStr})</td>
          <td>${r.inference_time_ms}</td>
          <td>
            <button class="btn ghost small" onclick="openFeedbackModal('${r.id}')">Feedback</button>
            <button class="btn danger small" onclick="deleteRecord('${r.id}')">Delete</button>
          </td>
        </tr>`;
      }).join("")
    : `<tr><td colspan="8" class="muted">No matching records.</td></tr>`;
}

window.deleteRecord = async (id) => {
  if (!confirm("Delete this detection record?")) return;
  const { error } = await sb.from("detections").delete().eq("id", id);
  if (error) return showAlert("Delete failed: " + error.message);
  await loadHistory();
};

window.openFeedbackModal = (detectionId) => {
  $("fb-detection-id").value = detectionId;
  $("fb-notes").value = "";
  setMsg("fb-msg", "");
  $("feedback-modal").classList.remove("hidden");
};

async function submitFeedback(e) {
  e.preventDefault();
  const detection_id = $("fb-detection-id").value;
  const issue_type = $("fb-type").value;
  const notes = $("fb-notes").value.trim();
  const { error } = await sb.from("feedback").insert({ detection_id, user_id: currentUser.id, issue_type, notes });
  if (error) return setMsg("fb-msg", error.message, "err");
  setMsg("fb-msg", "Feedback saved!", "ok");
  setTimeout(() => $("feedback-modal").classList.add("hidden"), 700);
  await renderAnalytics();
}

function renderBars(elId, entries, isPct = false) {
  const max = Math.max(1, ...entries.map(([, v]) => v));
  $(elId).innerHTML = entries.length
    ? entries.map(([label, val]) => {
        const pct = isPct ? Math.round(val * 100) : Math.round((val / max) * 100);
        const text = isPct ? `${(val * 100).toFixed(1)}%` : val;
        return `<div class="bar-row"><span>${label}</span><div class="bar-track"><div class="bar-fill" style="width:${pct}%"></div></div><strong>${text}</strong></div>`;
      }).join("")
    : `<p class="muted small">No data yet.</p>`;
}

async function renderAnalytics() {
  const byModel = {};
  const byClass = { guitar: 0, battery: 0, box: 0 };
  for (const r of historyCache) {
    byModel[r.model_id] = (byModel[r.model_id] || 0) + 1;
    for (const [k, v] of Object.entries(r.class_counts || {})) byClass[k] = (byClass[k] || 0) + Number(v);
  }
  renderBars("chart-models", Object.entries(byModel));
  renderBars("chart-classes", Object.entries(byClass));

  if (sb && currentUser) {
    const { data } = await sb.from("feedback").select("issue_type");
    const byIssue = { wrong_label: 0, false_positive: 0, missed_object: 0 };
    (data || []).forEach((f) => { byIssue[f.issue_type] = (byIssue[f.issue_type] || 0) + 1; });
    renderBars("chart-feedback", Object.entries(byIssue));
  }
}

function renderPerformance() {
  $("perf-body").innerHTML = MODEL_METRICS.map((m) => `<tr>
    <td><strong>${m.title}</strong></td>
    <td>${(m.precision * 100).toFixed(1)}%</td>
    <td>${(m.recall * 100).toFixed(1)}%</td>
    <td>${(m.f1 * 100).toFixed(1)}%</td>
    <td>${(m.map50 * 100).toFixed(1)}%</td>
    <td>${(m.map5095 * 100).toFixed(1)}%</td>
  </tr>`).join("");
  renderBars("perf-bars", MODEL_METRICS.map((m) => [m.title, m.map50]), true);
}

function exportCSV() {
  const rows = getFilteredHistory();
  const header = ["Date", "Model", "Source", "Image", "Threshold", "TotalObjects", "ClassCounts", "InferenceMs"];
  const lines = [header.join(",")];
  for (const r of rows) {
    lines.push([
      `"${r.created_at}"`, r.model_id, r.source_type, `"${(r.image_name || "").replace(/"/g, '""')}"`,
      r.confidence_threshold, r.total_objects, `"${JSON.stringify(r.class_counts || {}).replace(/"/g, '""')}"`, r.inference_time_ms
    ].join(","));
  }
  const blob = new Blob([lines.join("\n")], { type: "text/csv;charset=utf-8" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = "detection_history_report.csv";
  a.click();
}

async function loadAdminUsers() {
  const isAdmin = currentProfile?.role === "admin";
  $("admin-denied").classList.toggle("hidden", isAdmin);
  $("admin-content").classList.toggle("hidden", !isAdmin);
  if (!isAdmin) return;
  const { data, error } = await sb.from("profiles").select("*").order("created_at", { ascending: false });
  if (error) return showAlert("Could not load users: " + error.message);
  $("admin-body").innerHTML = (data || []).map((u) => `<tr>
    <td>${u.full_name || "-"}</td>
    <td>${u.email}</td>
    <td>${u.role}</td>
    <td>${u.status}</td>
    <td>${new Date(u.created_at).toLocaleDateString()}</td>
    <td>
      <button class="btn ghost small" onclick="toggleUserRole('${u.id}','${u.role}')">${u.role === "admin" ? "Set User" : "Set Admin"}</button>
      <button class="btn ${u.status === "active" ? "danger" : "primary"} small" onclick="toggleUserStatus('${u.id}','${u.status}')">${u.status === "active" ? "Disable" : "Enable"}</button>
    </td>
  </tr>`).join("");
}

window.toggleUserRole = async (id, cur) => {
  const next = cur === "admin" ? "user" : "admin";
  const { error } = await sb.from("profiles").update({ role: next }).eq("id", id);
  if (error) return showAlert("Update failed: " + error.message);
  await loadAdminUsers();
};

window.toggleUserStatus = async (id, cur) => {
  const next = cur === "active" ? "disabled" : "active";
  const { error } = await sb.from("profiles").update({ status: next }).eq("id", id);
  if (error) return showAlert("Update failed: " + error.message);
  await loadAdminUsers();
};

init();
