const { Pool } = require('pg');

let pool;
let initialized = false;

function getPool() {
  if (!process.env.DATABASE_URL) {
    return null;
  }

  if (!pool) {
    pool = new Pool({
      connectionString: process.env.DATABASE_URL,
      ssl: { rejectUnauthorized: false },
      max: 5,
    });
  }

  return pool;
}

function buildEvaluationRecord(result, runId) {
  return {
    runId,
    documentName: result?.inputFileName || 'uploaded-document',
    level: result?.overallAssessment?.level || 'N/A',
    score: Number(result?.overallAssessment?.score || 0),
    summary: result?.overallAssessment?.summary || '',
    payload: result,
  };
}

async function initializeDb() {
  if (!process.env.DATABASE_URL) {
    return { enabled: false, message: 'DATABASE_URL is not configured.' };
  }

  if (initialized) {
    return { enabled: true, message: 'Database already initialized.' };
  }

  const activePool = getPool();
  if (!activePool) {
    return { enabled: false, message: 'DATABASE_URL is not configured.' };
  }

  try {
    await activePool.query(`
      CREATE TABLE IF NOT EXISTS evaluation_results (
        id BIGSERIAL PRIMARY KEY,
        run_id TEXT UNIQUE NOT NULL,
        document_name TEXT NOT NULL,
        level TEXT NOT NULL,
        score NUMERIC(3,1) NOT NULL,
        summary TEXT,
        payload JSONB NOT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
    `);
    initialized = true;
    return { enabled: true, message: 'Connected to Neon PostgreSQL.' };
  } catch (error) {
    console.error('Database initialization failed:', error.message);
    return { enabled: false, message: error.message };
  }
}

async function saveEvaluationResult(result, runId) {
  if (!process.env.DATABASE_URL) {
    return { saved: false, reason: 'DATABASE_URL is not configured.' };
  }

  const activePool = getPool();
  if (!activePool) {
    return { saved: false, reason: 'DATABASE_URL is not configured.' };
  }

  const record = buildEvaluationRecord(result, runId);

  try {
    await activePool.query(
      `
        INSERT INTO evaluation_results (run_id, document_name, level, score, summary, payload)
        VALUES ($1, $2, $3, $4, $5, $6)
        ON CONFLICT (run_id) DO UPDATE SET
          document_name = EXCLUDED.document_name,
          level = EXCLUDED.level,
          score = EXCLUDED.score,
          summary = EXCLUDED.summary,
          payload = EXCLUDED.payload,
          created_at = NOW();
      `,
      [record.runId, record.documentName, record.level, record.score, record.summary, JSON.stringify(record.payload)],
    );

    return { saved: true, runId: record.runId, documentName: record.documentName };
  } catch (error) {
    console.error('Failed to save evaluation result:', error.message);
    return { saved: false, reason: error.message };
  }
}

async function getRecentEvaluations(limit = 10) {
  if (!process.env.DATABASE_URL) {
    return [];
  }

  const activePool = getPool();
  if (!activePool) {
    return [];
  }

  try {
    const result = await activePool.query(
      `
        SELECT run_id, document_name, level, score, summary, created_at
        FROM evaluation_results
        ORDER BY created_at DESC
        LIMIT $1;
      `,
      [limit],
    );
    return result.rows;
  } catch (error) {
    console.error('Failed to fetch evaluation results:', error.message);
    return [];
  }
}

module.exports = {
  buildEvaluationRecord,
  initializeDb,
  saveEvaluationResult,
  getRecentEvaluations,
};
