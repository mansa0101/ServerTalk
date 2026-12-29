/**
 * deploy.js
 * Push local GAS files (src/) and deploy/redeploy to the SAME Web App URL
 * based on the configured Google Apps Script ID.
 *
 * Usage:
 *   node deploy.js
 *   node deploy.js "Custom deployment description"
 */

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const SCRIPT_ID = process.env.GAS_SCRIPT_ID || '1KRg_gKgT8CmSOEtJFWq_B7CZlHFtIvfwxlD6ayQDlkp8Rwqx_Gp2Bq9A';
const ROOT_DIR = 'src';
const PROJECT_DIR = __dirname;
const CLASP_JSON_PATH = path.join(PROJECT_DIR, '.clasp.json');
const DEPLOY_STATE_PATH = path.join(PROJECT_DIR, '.gas-deployment.json');

function quoteArg(arg) {
  const str = String(arg);
  if (/[\s"&|<>^()]/.test(str)) {
    return `"${str.replace(/"/g, '\\"')}"`;
  }
  return str;
}

function runClasp(args, { capture = true } = {}) {
  const cmd = ['clasp', ...args.map(quoteArg)].join(' ');
  const res = spawnSync(cmd, {
    cwd: PROJECT_DIR,
    shell: true,
    encoding: 'utf8',
    stdio: capture ? ['inherit', 'pipe', 'pipe'] : 'inherit',
  });

  if (res.error) {
    throw res.error;
  }
  if (res.status !== 0) {
    const errMsg = capture
      ? `${res.stderr || ''}\n${res.stdout || ''}`.trim()
      : `clasp exited with code ${res.status}`;
    throw new Error(`Command failed: ${cmd}\n${errMsg}`);
  }
  return capture ? (res.stdout || '').trim() : '';
}

function ensureClaspConfig() {
  const srcPath = path.join(PROJECT_DIR, ROOT_DIR);
  if (!fs.existsSync(srcPath)) {
    throw new Error(`Source directory not found: ${srcPath}`);
  }

  let current = {};
  if (fs.existsSync(CLASP_JSON_PATH)) {
    try {
      current = JSON.parse(fs.readFileSync(CLASP_JSON_PATH, 'utf8'));
    } catch (_) {
      current = {};
    }
  }

  if (current.scriptId !== SCRIPT_ID || current.rootDir !== ROOT_DIR) {
    const nextConfig = { ...current, scriptId: SCRIPT_ID, rootDir: ROOT_DIR };
    fs.writeFileSync(CLASP_JSON_PATH, JSON.stringify(nextConfig, null, 2) + '\n', 'utf8');
    console.log(`[config] Updated .clasp.json -> scriptId=${SCRIPT_ID}, rootDir=${ROOT_DIR}`);
  }
}

function loadSavedState() {
  if (!fs.existsSync(DEPLOY_STATE_PATH)) return {};
  try {
    return JSON.parse(fs.readFileSync(DEPLOY_STATE_PATH, 'utf8')) || {};
  } catch (_) {
    return {};
  }
}

function saveDeployState(scriptId, deploymentId, versionNumber, description) {
  const state = loadSavedState();
  const webAppUrl = `https://script.google.com/macros/s/${deploymentId}/exec`;
  state[scriptId] = {
    scriptId,
    deploymentId,
    versionNumber: versionNumber || null,
    webAppUrl,
    description,
    updatedAt: new Date().toISOString(),
  };
  fs.writeFileSync(DEPLOY_STATE_PATH, JSON.stringify(state, null, 2) + '\n', 'utf8');
  return state[scriptId];
}

function parseJsonLoose(text) {
  const trimmed = (text || '').trim();
  if (!trimmed) return null;
  try {
    return JSON.parse(trimmed);
  } catch (_) {
    // Fallback: extract JSON array or object from mixed output
    const match = trimmed.match(/(\{[\s\S]*\}|\[[\s\S]*\])/);
    if (match) {
      try {
        return JSON.parse(match[1]);
      } catch (_) {
        return null;
      }
    }
    return null;
  }
}

function listDeployments() {
  const rawJson = runClasp(['list-deployments', SCRIPT_ID, '--json']);
  const parsed = parseJsonLoose(rawJson);
  if (Array.isArray(parsed)) return parsed;
  return [];
}

function findReusableDeploymentId(deployments) {
  // Filter out @HEAD deployments (they have no versionNumber and cannot be redeployed)
  const versioned = deployments.filter((d) => {
    const v = d.versionNumber ?? d.deploymentConfig?.versionNumber;
    return v !== undefined && v !== null && String(v) !== 'HEAD';
  });

  if (versioned.length === 0) return null;

  // Prefer previously saved deploymentId for this scriptId so the URL never changes
  const saved = loadSavedState()[SCRIPT_ID];
  if (saved && saved.deploymentId) {
    const match = versioned.find((d) => d.deploymentId === saved.deploymentId);
    if (match) return match.deploymentId;
  }

  // Otherwise reuse the first versioned deployment
  return versioned[0].deploymentId;
}

function extractDeploymentInfo(rawOutput, fallbackId) {
  const parsed = parseJsonLoose(rawOutput);
  if (parsed && typeof parsed === 'object') {
    return {
      deploymentId: parsed.deploymentId || fallbackId || null,
      versionNumber: parsed.versionNumber ?? parsed.deploymentConfig?.versionNumber ?? null,
    };
  }
  const idMatch = rawOutput.match(/(AKfycb[a-zA-Z0-9_-]+)/);
  const verMatch = rawOutput.match(/@(\d+)/);
  return {
    deploymentId: (idMatch && idMatch[1]) || fallbackId || null,
    versionNumber: verMatch ? Number(verMatch[1]) : null,
  };
}

function main() {
  const description = process.argv.slice(2).join(' ').trim() || `ServTalk deploy ${new Date().toISOString()}`;

  console.log('===============================================');
  console.log(' ServTalk GAS Deploy (Same Link)');
  console.log(` Script ID : ${SCRIPT_ID}`);
  console.log('===============================================');

  // 1. Ensure .clasp.json matches SCRIPT_ID
  ensureClaspConfig();

  // 2. Push local files to GAS
  console.log('\n[1/3] Pushing local code to Google Apps Script...');
  runClasp(['push', '--force'], { capture: false });

  // 3. Check existing deployments for this script ID
  console.log('\n[2/3] Checking existing deployments...');
  const deployments = listDeployments();
  const existingId = findReusableDeploymentId(deployments);

  let info;
  if (existingId) {
    console.log(`[3/3] Updating existing deployment (keeping the SAME link): ${existingId}`);
    const out = runClasp(['update-deployment', existingId, '-d', description, '--json']);
    info = extractDeploymentInfo(out, existingId);
  } else {
    console.log('[3/3] No versioned deployment found yet. Creating initial Web App deployment...');
    const out = runClasp(['create-deployment', '-d', description, '--json']);
    info = extractDeploymentInfo(out, null);
  }

  if (!info.deploymentId) {
    throw new Error('Could not determine deploymentId from clasp output.');
  }

  const record = saveDeployState(SCRIPT_ID, info.deploymentId, info.versionNumber, description);

  console.log('\n===============================================');
  console.log(' DEPLOY SUCCESSFUL!');
  console.log(` Script ID     : ${record.scriptId}`);
  console.log(` Deployment ID : ${record.deploymentId}`);
  if (record.versionNumber !== null) {
    console.log(` Version       : @${record.versionNumber}`);
  }
  console.log(` Web App URL   : ${record.webAppUrl}`);
  console.log('===============================================');
}

try {
  main();
} catch (err) {
  console.error('\n[ERROR]', err.message || err);
  process.exit(1);
}
