const fs = require('fs');
const path = require('path');
const mammoth = require('mammoth');
const pdfParse = require('pdf-parse');

const ACCEPTED_MIME_TYPES = new Set(['application/pdf', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', 'text/plain']);
const ACCEPTED_EXTENSIONS = new Set(['.pdf', '.docx', '.txt']);

function getFileName(file) {
  return file.originalname || file.originalFilename || file.originalFilename || '';
}

function isSupportedFile(file) {
  const extension = path.extname(getFileName(file)).toLowerCase();
  const mimeType = file.mimetype || '';
  return ACCEPTED_EXTENSIONS.has(extension) && (ACCEPTED_MIME_TYPES.has(mimeType) || mimeType === '' || mimeType.startsWith('text/') || mimeType === 'application/octet-stream');
}

function normalizeText(text) {
  return String(text || '').replace(/\s+/g, ' ').trim();
}

function normalizeTitle(title) {
  const normalized = String(title || '').trim();
  const lower = normalized.toLowerCase();

  if (lower.includes('chief technology officer') || lower.includes('cto')) {
    return 'CTO';
  }
  if (lower.includes('chief executive officer') || lower.includes('ceo')) {
    return 'CEO';
  }
  if (lower.includes('chief operating officer') || lower.includes('coo')) {
    return 'COO';
  }
  if (lower.includes('chief financial officer') || lower.includes('cfo')) {
    return 'CFO';
  }
  if (lower.includes('chief information officer') || lower.includes('cio')) {
    return 'CIO';
  }
  if (lower.includes('chief product officer') || lower.includes('cpo')) {
    return 'CPO';
  }

  return normalized.replace(/\s+/g, ' ').replace(/[.]+$/g, '').trim() || 'Untitled role';
}

function cleanFieldValue(value) {
  let cleaned = String(value || '')
    .replace(/^(responsibilities|responsibility|scope|reporting line|reports to|report to)\s*(include|:)?\s*/i, '')
    .replace(/warning[^.]*$/i, '')
    .replace(/\b(?:do not|do not use|personal details|personal|relationship|family|name|warning|warn)\b/gi, ' ')
    .replace(/\b(?:crm|erp|hris|sap|salesforce|oracle|jira|azure|aws|api|database|platform|application|service|tool|module|solution|system|systems|software|product|products)\b/gi, ' ')
    .replace(/\b(?:include|includes|including|and|the|to|for|of|with|from|on|in|into|over|across|through|via|under|use|details)\b/gi, ' ')
    .replace(/[:;,.()\-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .replace(/^s\s+/i, '')
    .replace(/^[^a-z0-9]+|[^a-z0-9]+$/gi, '')
    .trim();

  if (!cleaned) {
    return '';
  }

  const parts = cleaned.split(/\s+and\s+/i).map((part) => part.trim()).filter(Boolean);
  const meaningful = parts.filter((part) => part.split(/\s+/).length >= 2);
  const selected = meaningful.length ? meaningful.slice(0, 2) : parts.slice(0, 2);

  return selected.join(' and ').replace(/^./, (char) => char.toUpperCase());
}

function splitIntoSentences(text) {
  return text
    .split(/(?<=[.!?])\s+/)
    .map((segment) => segment.trim())
    .filter(Boolean);
}

function extractTitle(text) {
  const titleMatch = text.match(/job title[:\-]?\s*([^\n]+)/i) || text.match(/^(Senior|Lead|Manager|Director|Principal|Engineer|Analyst|Specialist|Consultant|Chief)\b[^\n]*/i);
  const rawTitle = titleMatch ? titleMatch[1]?.trim() || titleMatch[0].trim() : 'Untitled role';
  return normalizeTitle(rawTitle);
}

function extractFacts(text) {
  const normalized = normalizeText(text);
  const sentences = splitIntoSentences(normalized);

  const responsibilities = sentences
    .map((sentence) => {
      const match = sentence.match(/responsibilities?\s*(?:include|:)?\s*(.+)/i);
      if (match) {
        return cleanFieldValue(match[1]);
      }
      if (/responsib|lead|manage|coordinate|oversee|develop|drive|support|deliver|design/i.test(sentence)) {
        return cleanFieldValue(sentence);
      }
      return '';
    })
    .filter(Boolean)
    .slice(0, 4);

  const scope = sentences
    .map((sentence) => {
      const match = sentence.match(/scope\s*(?:include|:)?\s*(.+)/i);
      if (match) {
        return cleanFieldValue(match[1]);
      }
      if (/team|organization|stakeholder|country|region|business|function|portfolio|service/i.test(sentence)) {
        return cleanFieldValue(sentence);
      }
      return '';
    })
    .filter(Boolean)
    .slice(0, 3);

  const requirements = sentences
    .filter((sentence) => /experience|qualification|education|skill|knowledge|certif|competenc|expert/i.test(sentence))
    .map((sentence) => cleanFieldValue(sentence))
    .filter(Boolean)
    .slice(0, 3);

  const reportingLine = sentences
    .map((sentence) => {
      const match = sentence.match(/reporting line\s*(?:include|:)?\s*(.+)/i) || sentence.match(/reports\s+to\s+(.+)/i);
      return match ? cleanFieldValue(match[1]) : '';
    })
    .find(Boolean) || 'Reporting line not clearly stated.';

  return {
    title: extractTitle(normalized),
    reportingLine,
    responsibilities,
    scope,
    requirements,
    evidencePreview: normalized.slice(0, 260),
  };
}

function buildFactors(text) {
  const normalized = normalizeText(text).toLowerCase();
  const factorBlueprints = [
    {
      id: 'know-how',
      title: 'Know-how / knowledge required',
      keywords: ['technical', 'knowledge', 'specialist', 'expert', 'systems', 'analysis', 'strategy'],
      description: 'Measures the depth of expertise and breadth of knowledge required for the role.',
    },
    {
      id: 'problem-solving',
      title: 'Problem-solving / complexity',
      keywords: ['complex', 'critical', 'decision', 'resolve', 'ambiguity', 'strategic', 'challenge'],
      description: 'Captures the level of judgement and complexity expected in the role.',
    },
    {
      id: 'accountability',
      title: 'Accountability / impact',
      keywords: ['accountability', 'impact', 'budget', 'risk', 'ownership', 'outcomes', 'deliver'],
      description: 'Reflects the level of ownership and business impact expected.',
    },
    {
      id: 'scope',
      title: 'Scope and influence',
      keywords: ['team', 'stakeholder', 'organization', 'cross-functional', 'influence', 'portfolio'],
      description: 'Captures reach, influence, and breadth of operating context.',
    },
    {
      id: 'leadership',
      title: 'Leadership / people responsibility',
      keywords: ['lead', 'people', 'manager', 'mentor', 'coach', 'supervise'],
      description: 'Captures leadership, coaching, and people management expectations.',
    },
  ];

  return factorBlueprints.map((factor) => {
    const matchCount = factor.keywords.reduce((count, keyword) => count + (normalized.includes(keyword) ? 1 : 0), 0);
    const score = Math.min(5, 2 + matchCount);
    const level = score >= 4 ? 'Level 4' : score >= 3 ? 'Level 3' : score >= 2 ? 'Level 2' : 'Level 1';

    return {
      id: factor.id,
      title: factor.title,
      score,
      level,
      confidence: score >= 4 ? 'High' : score >= 3 ? 'Medium' : 'Low',
      rationale: `${factor.description} The role shows ${matchCount} strong evidence markers for this dimension.`,
      evidence: [
        {
          excerpt: normalized.slice(0, 180),
          source: 'JD excerpt',
          interpretation: 'Illustrative evidence derived from the uploaded description.',
        },
      ],
    };
  });
}

function buildOverallAssessment(factors) {
  const averageScore = factors.reduce((sum, factor) => sum + factor.score, 0) / factors.length;
  const level = averageScore >= 4.2 ? 'Level 4' : averageScore >= 3.3 ? 'Level 3' : averageScore >= 2.4 ? 'Level 2' : 'Level 1';

  return {
    score: Number(averageScore.toFixed(1)),
    level,
    summary: `The role appears to fit an illustrative ${level} profile with mixed evidence across dimensions.`,
  };
}

function buildReviewFlags(text) {
  const normalized = normalizeText(text);
  const flags = [];

  if (normalized.length < 250) {
    flags.push('The document is short and may not provide enough evidence for a robust assessment.');
  }
  if (/name|personal|relationship|family/i.test(normalized)) {
    flags.push('Personal or relationship details were detected and should not be used as evaluation evidence.');
  }
  if (/unclear|tbd|to be determined/i.test(normalized)) {
    flags.push('Some role expectations are ambiguous and should be reviewed by a human expert.');
  }

  return flags;
}

function buildAssumptions(text) {
  return [
    'The assessment is illustrative and not a formal Hay or compensation evaluation.',
    'Missing details were handled conservatively and marked as assumptions where needed.',
    text.length < 500 ? 'The role description appears to be concise, so confidence is moderate.' : 'The role description is sufficiently detailed for a first-pass assessment.',
  ];
}

function buildEvaluationResult(text, originalName) {
  const facts = extractFacts(text);
  const factors = buildFactors(text);
  const overallAssessment = buildOverallAssessment(factors);

  return {
    runId: null,
    inputFileName: originalName,
    preview: facts,
    factors,
    overallAssessment,
    assumptions: buildAssumptions(text),
    reviewFlags: buildReviewFlags(text),
    disclaimer: 'This POC uses illustrative factors and is not an official Hay methodology assessment.',
    provenance: {
      model: 'illustrative-local-heuristics',
      promptVersion: 'v0.1',
      knowledgeBaseVersion: 'illustrative-rubric-v0.1',
      rubricVersion: 'v0.1',
      generatedAt: new Date().toISOString(),
    },
  };
}

async function extractTextFromFile(file, filePath) {
  const extension = path.extname(getFileName(file)).toLowerCase();
  const absolutePath = filePath;

  switch (extension) {
    case '.pdf': {
      const data = await pdfParse(absolutePath);
      return data.text;
    }
    case '.docx': {
      const { value } = await mammoth.extractRawText({ path: absolutePath });
      return value;
    }
    case '.txt': {
      return fs.readFileSync(absolutePath, 'utf8');
    }
    default:
      throw new Error('Unsupported document type.');
  }
}

module.exports = {
  ACCEPTED_EXTENSIONS,
  ACCEPTED_MIME_TYPES,
  buildEvaluationResult,
  extractFacts,
  extractTextFromFile,
  isSupportedFile,
  normalizeText,
};
