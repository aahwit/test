const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const Busboy = require('busboy');
const { buildEvaluationResult, extractTextFromFile, isSupportedFile } = require('./domain/jeks');
const { initializeDb, saveEvaluationResult, getRecentEvaluations } = require('./db');

const DEFAULT_PORT = Number(process.env.PORT || 3000);
const UPLOAD_DIR = path.join(__dirname, '..', 'uploads');
const runStore = new Map();

if (!fs.existsSync(UPLOAD_DIR)) {
  fs.mkdirSync(UPLOAD_DIR, { recursive: true });
}

function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char]));
}

function createRunId() {
  return crypto.randomUUID();
}

function escapePdfText(value) {
  return String(value ?? '').replace(/[()\\]/g, '\\$&');
}

function buildPdfBuffer(runId, result) {
  const title = 'JEKS Executive Memo';
  const level = result.overallAssessment?.level || 'N/A';
  const score = result.overallAssessment?.score || 'N/A';
  const fileName = result.inputFileName || 'Unknown';
  const generatedAt = result.provenance?.generatedAt || new Date().toISOString();
  const factors = result.factors || [];

  const contentCommands = [];
  const addText = (x, y, text, size = 10, color = '0 0 0') => {
    contentCommands.push(`BT /F1 ${size} Tf ${color} rg ${x} ${y} Td (${escapePdfText(text)}) Tj ET`);
  };
  const addRect = (x, y, width, height, fillColor) => {
    contentCommands.push(`q ${fillColor} rg ${x} ${y} ${width} ${height} re f Q`);
  };
  const addLine = (x1, y1, x2, y2) => {
    contentCommands.push(`q 0.8 0.84 0.9 RG ${x1} ${y1} m ${x2} ${y2} l S Q`);
  };

  addRect(40, 730, 532, 84, '0.10 0.24 0.45');
  addText(60, 780, title, 18, '1 1 1');
  addText(60, 760, 'Job Evaluation Review', 10, '1 1 1');
  addText(60, 744, `Run ID: ${runId}`, 9, '1 1 1');

  addRect(40, 620, 532, 98, '0.96 0.98 1');
  addText(60, 690, 'Assessment summary', 13, '0.10 0.24 0.45');
  addText(60, 670, `Assessment level: ${level} | Score: ${score}/5`, 12, '0.12 0.16 0.22');
  addText(60, 652, `Source document: ${fileName}`, 10, '0.12 0.16 0.22');
  addText(60, 636, `Report generated: ${generatedAt}`, 9, '0.37 0.43 0.5');

  addText(60, 590, 'Executive summary', 12, '0.10 0.24 0.45');
  addText(60, 572, `• Role signal: ${result.preview?.title || 'Not detected'}`, 10, '0 0 0');
  addText(60, 556, `• Scope and influence: ${((result.preview?.scope || []).slice(0, 2).join(' • ') || 'Not detected')}`, 10, '0 0 0');
  addText(60, 540, `• Review status: ${result.reviewFlags?.length ? 'Requires expert review' : 'No major concerns detected'}`, 10, '0 0 0');

  addLine(40, 520, 572, 520);
  addText(60, 500, 'Factor summary', 12, '0.10 0.24 0.45');
  factors.forEach((factor, index) => {
    const y = 470 - index * 36;
    addRect(50, y - 16, 500, 22, '0.99 0.99 0.99');
    addText(60, y, `${factor.title} — Score ${factor.score}/5 (${factor.confidence})`, 9, '0.12 0.16 0.22');
  });

  addLine(40, 300, 572, 300);
  addText(60, 280, 'Assumptions', 12, '0.10 0.24 0.45');
  (result.assumptions || []).slice(0, 3).forEach((item, index) => {
    addText(60, 260 - index * 16, `• ${item}`, 9, '0 0 0');
  });

  addText(60, 220, 'Review flags', 12, '0.10 0.24 0.45');
  (result.reviewFlags || []).slice(0, 3).forEach((item, index) => {
    addText(60, 202 - index * 16, `• ${item}`, 9, '0 0 0');
  });

  addText(60, 80, result.disclaimer || 'This assessment is illustrative for testing purposes and is not an official compensation or grading decision.', 9, '0.6 0.1 0.2');

  const contentStream = contentCommands.join('\n');
  const streamBuffer = Buffer.from(`${contentStream}\n`, 'utf8');

  const objects = [];
  objects.push('<< /Type /Catalog /Pages 2 0 R >>');
  objects.push('<< /Type /Pages /Kids [3 0 R] /Count 1 >>');
  objects.push('<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>');
  objects.push(`<< /Length ${streamBuffer.length} >>\nstream\n${contentStream}\nendstream`);
  objects.push('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>');

  let pdf = '%PDF-1.4\n';
  const offsets = [];
  objects.forEach((body, index) => {
    offsets.push(pdf.length);
    pdf += `${index + 1} 0 obj\n${body}\nendobj\n`;
  });

  const xrefOffset = pdf.length;
  pdf += `xref\n0 ${objects.length + 1}\n`;
  pdf += '0000000000 65535 f \n';
  offsets.forEach((offset) => {
    pdf += `${String(offset).padStart(10, '0')} 00000 n \n`;
  });
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF`;

  return Buffer.from(pdf, 'utf8');
}

async function renderPage(result, runId, dbStatus = null, recentRows = []) {
  const safeResult = result || {};
  const overallScore = Number(safeResult.overallAssessment?.score || 0);
  const scorePercent = Math.max(0, Math.min(100, (overallScore / 5) * 100));
  const ringStroke = Math.max(12, Math.round((scorePercent / 100) * 283));
  const factors = (safeResult.factors || []).map((factor) => `
    <div class="factor-card">
      <div class="factor-title-row">
        <h3>${escapeHtml(factor.title)}</h3>
        <span class="pill">Score ${escapeHtml(factor.score)}/5</span>
      </div>
      <div class="factor-bar"><span style="width: ${Math.max(12, (factor.score / 5) * 100)}%"></span></div>
      <p>${escapeHtml(factor.rationale)}</p>
      <div class="meta">Confidence: ${escapeHtml(factor.confidence)} · Level: ${escapeHtml(factor.level)}</div>
    </div>
  `).join('');

  const assumptions = (safeResult.assumptions || []).map((item) => `<li>${escapeHtml(item)}</li>`).join('');
  const reviewFlags = (safeResult.reviewFlags || []).map((item) => `<li>${escapeHtml(item)}</li>`).join('');
  const previewItems = [
    ['Job title', safeResult.preview?.title || 'Not detected'],
    ['Reporting line', safeResult.preview?.reportingLine || 'Not detected'],
    ['Responsibilities', (safeResult.preview?.responsibilities || []).slice(0, 2).join(' · ') || 'Not detected'],
    ['Scope', (safeResult.preview?.scope || []).slice(0, 2).join(' · ') || 'Not detected'],
  ];

  const previewHtml = previewItems.map(([label, value]) => `
    <div class="preview-item">
      <strong>${escapeHtml(label)}</strong>
      <span>${escapeHtml(value)}</span>
    </div>
  `).join('');

  const summaryRows = (safeResult.factors || []).map((factor) => `
    <tr>
      <td>${escapeHtml(factor.title)}</td>
      <td>${escapeHtml(factor.score)}/5</td>
      <td>${escapeHtml(factor.level)}</td>
      <td>${escapeHtml(factor.confidence)}</td>
    </tr>
  `).join('');

  const downloadButton = runId ? `<a class="secondary" href="/download-pdf?runId=${encodeURIComponent(runId)}" download="jeks-report.pdf">ดาวน์โหลดรายงาน PDF</a>` : '';
  const dbStatusBlock = dbStatus ? `<section class="card"><div class="section-head"><div><p class="eyebrow">Database</p><h2>Neon PostgreSQL connection status</h2></div><span class="pill">${escapeHtml(dbStatus.enabled ? 'Connected' : 'Pending')}</span></div><p>${escapeHtml(dbStatus.message)}</p>${recentRows.length ? `<div class="meta">Latest evaluation records: ${recentRows.length}</div>` : ''}</section>` : '';
  const recentRowsHtml = recentRows.length ? recentRows.map((row) => `
    <tr>
      <td>${escapeHtml(row.document_name || row.documentName || 'Unknown')}</td>
      <td>${escapeHtml(row.level || 'N/A')}</td>
      <td>${escapeHtml(String(row.score ?? 'N/A'))}</td>
      <td>${escapeHtml(new Date(row.created_at || row.createdAt || Date.now()).toLocaleString('en-GB'))}</td>
    </tr>
  `).join('') : '<tr><td colspan="4">No evaluation records have been saved to Neon yet.</td></tr>';

  return `<!DOCTYPE html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>JEKS Report</title>
    <style>
      :root { color-scheme: dark; --bg-1: #07111f; --bg-2: #16233f; --accent: #38bdf8; --accent-2: #818cf8; --accent-3: #22c55e; }
      body { margin: 0; font-family: Inter, 'Segoe UI', sans-serif; background: radial-gradient(circle at top left, rgba(56, 189, 248, 0.24), transparent 24%), linear-gradient(135deg, var(--bg-1), var(--bg-2)); color: #f8fafc; }
      .shell { max-width: 1200px; margin: 0 auto; padding: 24px; }
      .hero, .card { background: linear-gradient(145deg, rgba(15, 23, 42, 0.92), rgba(30, 41, 59, 0.84)); border: 1px solid rgba(255,255,255,0.12); border-radius: 24px; box-shadow: 0 24px 60px rgba(2, 6, 23, 0.32); }
      .hero { padding: 28px; margin-bottom: 20px; overflow: hidden; position: relative; }
      .hero::before { content: ''; position: absolute; right: -60px; top: -60px; width: 220px; height: 220px; background: radial-gradient(circle, rgba(129, 140, 248, 0.24), transparent 70%); border-radius: 50%; }
      .hero-grid { display: grid; grid-template-columns: 1.15fr 0.85fr; gap: 20px; align-items: center; position: relative; z-index: 1; }
      .hero h1 { margin: 0 0 10px; font-size: 2.05rem; line-height: 1.15; }
      .hero p { margin: 0; color: #cbd5e1; line-height: 1.7; }
      .hero-badges { display: flex; flex-wrap: wrap; gap: 10px; margin-bottom: 14px; }
      .badge { padding: 8px 12px; border-radius: 999px; background: rgba(255,255,255,0.08); color: #dbeafe; font-size: 0.84rem; border: 1px solid rgba(255,255,255,0.12); }
      .brand-bar { display: flex; justify-content: space-between; align-items: center; gap: 12px; padding: 12px 14px; border-radius: 16px; background: rgba(255,255,255,0.06); border: 1px solid rgba(255,255,255,0.1); margin-bottom: 14px; }
      .brand-mark { display: flex; align-items: center; gap: 10px; }
      .brand-icon { width: 40px; height: 40px; display: grid; place-items: center; border-radius: 12px; font-weight: 800; color: #07111f; background: linear-gradient(135deg, #7dd3fc, #818cf8); }
      .brand-mark strong { display: block; font-size: 0.95rem; }
      .brand-mark span { color: #cbd5e1; font-size: 0.8rem; }
      .brand-pill { padding: 8px 12px; border-radius: 999px; background: rgba(34, 197, 94, 0.16); color: #bbf7d0; font-size: 0.83rem; }
      .hero-illustration { border-radius: 22px; background: linear-gradient(135deg, rgba(56, 189, 248, 0.15), rgba(129, 140, 248, 0.18)); padding: 18px; border: 1px solid rgba(255,255,255,0.14); }
      .hero-illustration svg { width: 100%; height: auto; display: block; }
      .drop-zone { margin-top: 18px; border: 2px dashed rgba(125, 211, 252, 0.4); border-radius: 18px; padding: 18px; background: rgba(15, 23, 42, 0.45); transition: border-color 180ms ease, transform 180ms ease; }
      .drop-zone.dragging { border-color: #38bdf8; transform: translateY(-2px); }
      .drop-zone strong { display: block; margin-bottom: 8px; color: #f8fafc; }
      .actions { display: flex; flex-wrap: wrap; gap: 12px; align-items: center; margin-top: 14px; }
      .file-meta { color: #cbd5e1; font-size: 0.95rem; }
      button, .secondary { border: none; padding: 12px 16px; border-radius: 999px; background: linear-gradient(90deg, var(--accent), var(--accent-2)); color: white; cursor: pointer; font-weight: 700; text-decoration: none; display: inline-flex; align-items: center; justify-content: center; box-shadow: 0 10px 20px rgba(56, 189, 248, 0.18); }
      .secondary { background: linear-gradient(90deg, #4f46e5, #7c3aed); }
      .card { padding: 24px; margin-bottom: 18px; }
      .section-head { display: flex; justify-content: space-between; align-items: center; gap: 10px; margin-bottom: 12px; }
      .section-head h2 { margin: 0; font-size: 1.15rem; }
      .eyebrow { letter-spacing: 0.2em; text-transform: uppercase; color: #7dd3fc; font-size: 0.74rem; margin: 0 0 4px; font-weight: 700; }
      .grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(240px, 1fr)); gap: 16px; }
      .preview-item, .metric-card { display: flex; flex-direction: column; gap: 4px; padding: 14px; border-radius: 16px; background: rgba(255,255,255,0.05); border: 1px solid rgba(255,255,255,0.08); }
      .preview-item strong { color: #f8fafc; }
      .factor-card { padding: 16px; border-radius: 16px; background: rgba(255,255,255,0.05); border-left: 3px solid rgba(56, 189, 248, 0.75); border-top: 1px solid rgba(255,255,255,0.08); }
      .factor-title-row { display: flex; justify-content: space-between; align-items: center; gap: 8px; }
      .factor-bar { width: 100%; height: 8px; border-radius: 999px; background: rgba(255,255,255,0.08); overflow: hidden; margin: 8px 0 10px; }
      .factor-bar span { display: block; height: 100%; border-radius: inherit; background: linear-gradient(90deg, var(--accent), var(--accent-3)); }
      .pill { background: rgba(56,189,248,0.2); color: #7dd3fc; padding: 6px 10px; border-radius: 999px; font-size: 0.8rem; }
      .meta { margin-top: 8px; color: #94a3b8; font-size: 0.95rem; }
      .summary-card { display: grid; grid-template-columns: 220px 1fr; gap: 20px; align-items: center; }
      .score-ring { position: relative; width: 140px; height: 140px; margin: 0 auto; }
      .score-ring svg { width: 100%; height: 100%; transform: rotate(-90deg); }
      .score-ring circle { fill: none; stroke: rgba(255,255,255,0.12); stroke-width: 12; }
      .score-ring .progress { stroke: url(#ringGradient); stroke-width: 12; stroke-linecap: round; stroke-dasharray: 283; stroke-dashoffset: ${Math.max(0, 283 - ringStroke)}; }
      .score-ring .score-value { position: absolute; inset: 0; display: grid; place-items: center; text-align: center; }
      .score-ring .score-value strong { font-size: 1.8rem; display: block; }
      .score-ring .score-value span { color: #7dd3fc; font-size: 0.9rem; }
      .metrics-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(160px, 1fr)); gap: 12px; }
      .metric-card.accent { background: linear-gradient(135deg, rgba(56,189,248,0.2), rgba(129,140,248,0.18)); }
      .metric-card strong { font-size: 1.15rem; margin: 4px 0; color: #f8fafc; }
      .metric-label { font-size: 0.8rem; letter-spacing: 0.12em; text-transform: uppercase; color: #7dd3fc; }
      .summary-table { width: 100%; border-collapse: collapse; overflow: hidden; border-radius: 14px; }
      .summary-table th, .summary-table td { padding: 12px 10px; text-align: left; border-bottom: 1px solid rgba(255,255,255,0.1); }
      .summary-table th { background: rgba(56,189,248,0.14); color: #bae6fd; font-size: 0.8rem; text-transform: uppercase; letter-spacing: 0.12em; }
      .summary-table tr:last-child td { border-bottom: none; }
      ul { margin: 0; padding-left: 18px; color: #dbeafe; }
      .disclaimer { color: #fda4af; font-size: 0.95rem; }
      .status { color: #86efac; font-weight: 700; }
      .progress-wrap { margin-top: 12px; display: none; }
      .progress-bar { width: 100%; height: 10px; background: rgba(255,255,255,0.12); border-radius: 999px; overflow: hidden; }
      .progress-fill { height: 100%; width: 2%; background: linear-gradient(90deg, var(--accent), var(--accent-3)); transition: width 220ms ease; }
      .progress-text { margin-top: 6px; font-size: 0.95rem; color: #bae6fd; }
      @media (max-width: 700px) { .shell { padding: 16px; } .hero-grid { grid-template-columns: 1fr; } .summary-card { grid-template-columns: 1fr; } .hero h1 { font-size: 1.6rem; } }
    </style>
  </head>
  <body>
    <div class="shell">
      <section class="hero">
        <div class="hero-grid">
          <div>
            <div class="hero-badges">
              <span class="badge">Executive memo</span>
              <span class="badge">Brand-ready report</span>
              <span class="badge">PDF export ready</span>
            </div>
            <div class="brand-bar">
              <div class="brand-mark">
                <div class="brand-icon">J</div>
                <div>
                  <strong>JEKS</strong>
                  <span>Executive Review System</span>
                </div>
              </div>
              <div class="brand-pill">Executive reporting system</div>
            </div>
            <h1>Role and Position Evaluation Report</h1>
            <p>Upload a job description in PDF, DOCX, or TXT format to generate a formal executive summary with core insights, evaluation factors, and review considerations.</p>
            <form id="upload-form" action="/" method="post" enctype="multipart/form-data">
              <div id="drop-zone" class="drop-zone">
                <strong>Drag and drop a JD here</strong>
                <span class="file-meta" id="file-meta">Choose a PDF, DOCX, or TXT file to begin.</span>
                <div class="actions">
                  <input id="document-input" type="file" name="document" accept=".pdf,.docx,.txt" required />
                  <button type="submit">Analyze JD</button>
                  ${downloadButton}
                </div>
              </div>
              <div id="progress-wrap" class="progress-wrap" aria-live="polite">
                <div class="progress-bar">
                  <div id="progress-fill" class="progress-fill"></div>
                </div>
                <div id="progress-text" class="progress-text">Preparing analysis…</div>
              </div>
            </form>
          </div>
          <div class="hero-illustration" aria-hidden="true">
            <svg viewBox="0 0 320 220" role="img" aria-label="Illustrated report preview">
              <rect x="22" y="26" width="276" height="168" rx="20" fill="#07111f" stroke="rgba(255,255,255,0.16)" stroke-width="2"></rect>
              <rect x="44" y="46" width="92" height="14" rx="7" fill="#38bdf8" opacity="0.8"></rect>
              <rect x="44" y="72" width="140" height="10" rx="5" fill="#cbd5e1" opacity="0.65"></rect>
              <rect x="44" y="92" width="114" height="10" rx="5" fill="#cbd5e1" opacity="0.5"></rect>
              <circle cx="242" cy="94" r="38" fill="none" stroke="#818cf8" stroke-width="12" opacity="0.9"></circle>
              <path d="M212 96 C222 80, 254 80, 264 96" fill="none" stroke="#22c55e" stroke-width="10" stroke-linecap="round"></path>
              <path d="M76 136 C104 120, 122 118, 158 126 C186 132, 214 150, 246 148" fill="none" stroke="#7dd3fc" stroke-width="8" stroke-linecap="round"></path>
              <circle cx="76" cy="136" r="7" fill="#38bdf8"></circle>
              <circle cx="158" cy="126" r="7" fill="#818cf8"></circle>
              <circle cx="246" cy="148" r="7" fill="#22c55e"></circle>
            </svg>
          </div>
        </div>
      </section>
      ${safeResult.inputFileName ? `<section class="card summary-card">
        <div class="score-ring">
          <svg viewBox="0 0 120 120" aria-hidden="true">
            <defs>
              <linearGradient id="ringGradient" x1="0%" y1="0%" x2="100%" y2="100%">
                <stop offset="0%" stop-color="#38bdf8"></stop>
                <stop offset="100%" stop-color="#22c55e"></stop>
              </linearGradient>
            </defs>
            <circle cx="60" cy="60" r="44"></circle>
            <circle class="progress" cx="60" cy="60" r="44"></circle>
          </svg>
          <div class="score-value">
            <div>
              <strong>${escapeHtml(safeResult.overallAssessment?.score || 'N/A')}</strong>
              <span>/ 5</span>
            </div>
          </div>
        </div>
        <div>
          <p class="eyebrow">Executive summary</p>
          <h2>${escapeHtml(safeResult.overallAssessment?.level || 'N/A')}</h2>
          <p>${escapeHtml(safeResult.overallAssessment?.summary || 'This is an illustrative internal review and not an official decision.')}</p>
          <div class="metrics-grid" style="margin-top: 12px;">
            <div class="metric-card accent">
              <span class="metric-label">Document</span>
              <strong>${escapeHtml(safeResult.inputFileName)}</strong>
              <p>Analysis completed</p>
            </div>
            <div class="metric-card">
              <span class="metric-label">Confidence</span>
              <strong>${escapeHtml((safeResult.factors || [])[0]?.confidence || 'Medium')}</strong>
              <p>Illustrative score</p>
            </div>
            <div class="metric-card">
              <span class="metric-label">Review status</span>
              <strong>${(safeResult.reviewFlags || []).length ? 'Requires review' : 'Stable'}</strong>
              <p>${(safeResult.reviewFlags || []).length ? `${safeResult.reviewFlags.length} review note(s)` : 'No major concerns'}</p>
            </div>
          </div>
        </div>
      </section>` : ''}
      ${safeResult.preview ? `<section class="card"><div class="section-head"><div><p class="eyebrow">Role baseline</p><h2>Job description overview</h2></div><span class="pill">Evidence</span></div><div class="grid">${previewHtml}</div></section>` : ''}
      ${safeResult.factors ? `<section class="card"><div class="section-head"><div><p class="eyebrow">Factor score summary</p><h2>Evaluation results by factor</h2></div><span class="pill">Score</span></div><table class="summary-table"><thead><tr><th>Factor</th><th>Score</th><th>Level</th><th>Confidence</th></tr></thead><tbody>${summaryRows}</tbody></table></section>` : ''}
      ${safeResult.factors ? `<section class="card"><div class="section-head"><div><p class="eyebrow">Factor detail</p><h2>Overall assessment view</h2></div><span class="pill">Scored</span></div><div class="grid">${factors}</div></section>` : ''}
      ${safeResult.overallAssessment ? `<section class="card"><div class="section-head"><div><p class="eyebrow">Assessment note</p><h2>Overall evaluation summary</h2></div><span class="pill">${escapeHtml(safeResult.overallAssessment.level)}</span></div><p><strong>${escapeHtml(safeResult.overallAssessment.level)}</strong> · Score ${escapeHtml(safeResult.overallAssessment.score)}/5</p><p>${escapeHtml(safeResult.overallAssessment.summary)}</p></section>` : ''}
      ${safeResult.assumptions && safeResult.assumptions.length ? `<section class="card"><div class="section-head"><div><p class="eyebrow">Assumptions</p><h2>Points considered in the assessment</h2></div><span class="pill">Guidance</span></div><ul>${assumptions}</ul></section>` : ''}
      ${safeResult.reviewFlags && safeResult.reviewFlags.length ? `<section class="card"><div class="section-head"><div><p class="eyebrow">Review flags</p><h2>Areas to review further</h2></div><span class="pill">Watchlist</span></div><ul>${reviewFlags}</ul></section>` : ''}
      ${dbStatusBlock}
      <section class="card"><div class="section-head"><div><p class="eyebrow">Evaluation history</p><h2>Latest entries from Neon</h2></div><span class="pill">History</span></div><table class="summary-table"><thead><tr><th>Document</th><th>Level</th><th>Score</th><th>Recorded at</th></tr></thead><tbody>${recentRowsHtml}</tbody></table></section>
      <section class="card"><p class="disclaimer">${escapeHtml(safeResult.disclaimer || 'This report uses illustrative criteria to support internal review and is not an official compensation or grading decision.')}</p></section>
    </div>
    <script>
      const form = document.getElementById('upload-form');
      const input = document.getElementById('document-input');
      const dropZone = document.getElementById('drop-zone');
      const fileMeta = document.getElementById('file-meta');
      const progressWrap = document.getElementById('progress-wrap');
      const progressFill = document.getElementById('progress-fill');
      const progressText = document.getElementById('progress-text');

      const setFileLabel = () => {
        const name = input.files && input.files[0] ? input.files[0].name : 'Choose a PDF, DOCX, or TXT file to begin.';
        fileMeta.textContent = name;
      };

      input.addEventListener('change', setFileLabel);

      ['dragenter', 'dragover'].forEach((eventName) => {
        dropZone.addEventListener(eventName, (event) => {
          event.preventDefault();
          dropZone.classList.add('dragging');
        });
      });

      ['dragleave', 'drop'].forEach((eventName) => {
        dropZone.addEventListener(eventName, (event) => {
          event.preventDefault();
          dropZone.classList.remove('dragging');
        });
      });

      dropZone.addEventListener('drop', (event) => {
        const files = event.dataTransfer?.files;
        if (files && files.length) {
          const dataTransfer = new DataTransfer();
          dataTransfer.items.add(files[0]);
          input.files = dataTransfer.files;
          setFileLabel();
        }
      });

      form.addEventListener('submit', () => {
        progressWrap.style.display = 'block';
        progressFill.style.width = '12%';
        progressText.textContent = 'Uploading and extracting document…';
        let progress = 12;
        const interval = window.setInterval(() => {
          progress = Math.min(progress + 14, 92);
          progressFill.style.width = progress + '%';
          if (progress < 30) {
            progressText.textContent = 'Uploading and extracting document…';
          } else if (progress < 70) {
            progressText.textContent = 'Identifying evidence and scoring factors…';
          } else {
            progressText.textContent = 'Rendering dashboard…';
          }
        }, 350);
        window.addEventListener('load', () => window.clearInterval(interval), { once: true });
      });
    </script>
  </body>
</html>`;
}

function parseMultipart(req) {
  return new Promise((resolve, reject) => {
    const busboy = Busboy({ headers: req.headers, limits: { files: 1, fileSize: 10 * 1024 * 1024 } });
    const fields = {};
    const filePromises = [];

    busboy.on('field', (name, value) => {
      fields[name] = value;
    });

    busboy.on('file', (fieldname, fileStream, info) => {
      const { filename, mimeType } = info;
      const tempPath = path.join(UPLOAD_DIR, `${Date.now()}-${filename || 'upload'}`);
      const writeStream = fs.createWriteStream(tempPath);

      const filePromise = new Promise((resolveFile, rejectFile) => {
        fileStream.on('error', rejectFile);
        writeStream.on('error', rejectFile);
        writeStream.on('finish', () => {
          resolveFile({
            filepath: tempPath,
            originalFilename: filename || 'uploaded-file',
            mimetype: mimeType || 'application/octet-stream',
          });
        });
        fileStream.pipe(writeStream);
      });

      filePromises.push(filePromise);
    });

    busboy.on('finish', async () => {
      try {
        const files = await Promise.all(filePromises);
        resolve({ files, fields });
      } catch (error) {
        reject(error);
      }
    });

    busboy.on('error', reject);
    req.pipe(busboy);
  });
}

const server = http.createServer(async (req, res) => {
  const dbStatus = await initializeDb();
  const recentRows = await getRecentEvaluations(5);
  const url = new URL(req.url, 'http://localhost');

  if (req.method === 'GET' && url.pathname === '/download-pdf') {
    const runId = url.searchParams.get('runId');
    const result = runStore.get(runId);

    if (!result) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Run not found.');
      return;
    }

    const pdfBuffer = buildPdfBuffer(runId, result);
    res.writeHead(200, {
      'Content-Type': 'application/pdf',
      'Content-Disposition': `attachment; filename="jeks-dashboard-${runId}.pdf"`,
      'Content-Length': pdfBuffer.length,
    });
    res.end(pdfBuffer);
    return;
  }

  if (req.method === 'GET') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(await renderPage(null, null, dbStatus, recentRows));
    return;
  }

  if (req.method === 'POST' && url.pathname === '/') {
    try {
      const { files } = await parseMultipart(req);
      const uploadedFile = files[0];

      if (!uploadedFile) {
        res.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(await renderPage({ disclaimer: 'Please upload a file.' }, null, dbStatus, recentRows));
        return;
      }

      if (!isSupportedFile(uploadedFile)) {
        res.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(await renderPage({ disclaimer: 'Unsupported file type. Please upload a PDF, DOCX, or TXT file.' }, null, dbStatus, recentRows));
        return;
      }

      try {
        const text = await extractTextFromFile(uploadedFile, uploadedFile.filepath);
        const result = buildEvaluationResult(text, uploadedFile.originalFilename || 'uploaded-document');
        const runId = createRunId();
        result.runId = runId;
        runStore.set(runId, result);
        const saveResult = await saveEvaluationResult(result, runId);
        const refreshedDbStatus = saveResult.saved ? { enabled: true, message: `Saved to Neon PostgreSQL (${saveResult.documentName})` } : { enabled: false, message: saveResult.reason || 'Database save failed.' };
        const refreshedRows = await getRecentEvaluations(5);
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(await renderPage(result, runId, refreshedDbStatus, refreshedRows));
      } catch (error) {
        res.writeHead(500, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(await renderPage({ disclaimer: `Analysis failed: ${error.message}` }, null, dbStatus, recentRows));
      }
    } catch (error) {
      res.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(await renderPage({ disclaimer: `Unable to process upload: ${error.message}` }, null, dbStatus, recentRows));
    }
    return;
  }

  res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
  res.end('Not found');
});

function startServer(port) {
  const onError = (error) => {
    if (error.code === 'EADDRINUSE' && port < 3100) {
      const nextPort = port + 1;
      console.warn(`Port ${port} is busy. Trying ${nextPort} instead.`);
      server.removeListener('error', onError);
      startServer(nextPort);
      return;
    }

    throw error;
  };

  server.once('error', onError);
  server.listen(port, () => {
    console.log(`Server is running at http://localhost:${port}`);
  });
}

startServer(DEFAULT_PORT);
