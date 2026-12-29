/**
 * pull.js
 * Pull latest GAS source files into src/ and display the active Web App URL
 * based on the configured Google Apps Script ID.
 *
 * Usage:
 *   node pull.js
 *   node pull.js --delete   (also deletes local files not present on GAS)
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
    fs.mkdirSync(srcPath, { recursive: true });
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

function parseJsonLoose(text) {
  const trimmed = (text || '').trim();
  if (!trimmed) return null;
  try {
    return JSON.parse(trimmed);
  } catch (_) {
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

function syncDeploymentLink() {
  const raw = runClasp(['list-deployments', SCRIPT_ID, '--json']);
  const deployments = parseJsonLoose(raw);
  if (!Array.isArray(deployments)) return null;

  const versioned = deployments.filter((d) => {
    const v = d.versionNumber ?? d.deploymentConfig?.versionNumber;
    return v !== undefined && v !== null && String(v) !== 'HEAD';
  });

  if (versioned.length === 0) return null;

  let state = {};
  if (fs.existsSync(DEPLOY_STATE_PATH)) {
    try {
      state = JSON.parse(fs.readFileSync(DEPLOY_STATE_PATH, 'utf8')) || {};
    } catch (_) {
      state = {};
    }
  }

  const savedId = state[SCRIPT_ID]?.deploymentId;
  const chosen = (savedId && versioned.find((d) => d.deploymentId === savedId)) || versioned[0];
  const versionNumber = chosen.versionNumber ?? chosen.deploymentConfig?.versionNumber ?? null;
  const webAppUrl = `https://script.google.com/macros/s/${chosen.deploymentId}/exec`;

  state[SCRIPT_ID] = {
    scriptId: SCRIPT_ID,
    deploymentId: chosen.deploymentId,
    versionNumber,
    webAppUrl,
    syncedAt: new Date().toISOString(),
  };
  fs.writeFileSync(DEPLOY_STATE_PATH, JSON.stringify(state, null, 2) + '\n', 'utf8');
  return state[SCRIPT_ID];
}

function main() {
  const deleteUnused = process.argv.includes('--delete') || process.argv.includes('-d');

  console.log('===============================================');
  console.log(' ServTalk GAS Pull');
  console.log(` Script ID : ${SCRIPT_ID}`);
  console.log('===============================================');

  // 1. Ensure .clasp.json points to SCRIPT_ID and src/
  ensureClaspConfig();

  // 2. Pull files from GAS
  console.log('\n[1/2] Pulling files from Google Apps Script into src/...');
  const pullArgs = ['pull'];
  if (deleteUnused) {
    pullArgs.push('--deleteUnusedFiles', '--force');
  }
  runClasp(pullArgs, { capture: false });

  // 3. Sync and show current Web App deployment link
  console.log('\n[2/2] Checking active Web App deployment link...');
  const info = syncDeploymentLink();

  console.log('\n===============================================');
  console.log(' PULL SUCCESSFUL!');
  console.log(` Script ID     : ${SCRIPT_ID}`);
  if (info) {
    console.log(` Deployment ID : ${info.deploymentId}`);
    if (info.versionNumber !== null) {
      console.log(` Version       : @${info.versionNumber}`);
    }
    console.log(` Web App URL   : ${info.webAppUrl}`);
  } else {
    console.log(' Web App URL   : (Not deployed yet — run "node deploy.js")');
  }
  console.log('===============================================');
}

try {
  main();
} catch (err) {
  console.error('\n[ERROR]', err.message || err);
  process.exit(1);
}
