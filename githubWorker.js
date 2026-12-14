const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');
const { processWebStickerJob } = require('./stickerEngine');

const VPS2_BASE_URL = (process.env.VPS2_BASE_URL || '').replace(/\/+$/, '');
const VPS1_BRIDGE_URL = (process.env.VPS1_BRIDGE_URL || '').replace(/\/+$/, '');
const WEB_API_SECRET = process.env.WEB_API_SECRET || 'yonru-vps2-secret-2026';
const IDLE_TIMEOUT_MS = (Number(process.env.IDLE_TIMEOUT_SEC) || 240) * 1000;

if (!VPS2_BASE_URL || !VPS1_BRIDGE_URL) {
    console.error('[FATAL] VPS2_BASE_URL atau VPS1_BRIDGE_URL belum diisi di GitHub Secrets!');
    process.exit(1);
}

const WORK_DIR = path.join(__dirname, 'gh_temp');
if (!fs.existsSync(WORK_DIR)) fs.mkdirSync(WORK_DIR, { recursive: true });

let currentState = 'idle'; // 'idle' | 'busy'
let currentJobId = null;
let isShuttingDown = false;

function requestJson(baseUrl, apiPath, method = 'GET', payload = null, timeoutMs = 45000) {
    return new Promise((resolve, reject) => {
        const target = new URL(baseUrl + apiPath);
        const lib = target.protocol === 'https:' ? https : http;
        const bodyStr = payload ? JSON.stringify(payload) : null;

        const req = lib.request({
            hostname: target.hostname,
            port: target.port || (target.protocol === 'https:' ? 443 : 80),
            path: target.pathname + target.search,
            method,
            timeout: timeoutMs,
            headers: {
                'x-web-secret': WEB_API_SECRET,
                ...(bodyStr ? {
                    'Content-Type': 'application/json',
                    'Content-Length': Buffer.byteLength(bodyStr)
                } : {})
            }
        }, (res) => {
            let raw = '';
            res.on('data', c => { raw += c; });
            res.on('end', () => {
                try {
                    resolve({ statusCode: res.statusCode || 200, data: raw ? JSON.parse(raw) : {} });
                } catch (e) {
                    reject(new Error(`Respon JSON tidak valid dari ${apiPath}`));
                }
            });
        });

        req.on('timeout', () => {
            req.destroy();
            reject(new Error(`Timeout menghubungi ${apiPath}`));
        });
        req.on('error', reject);
        if (bodyStr) req.write(bodyStr);
        req.end();
    });
}

function downloadFile(baseUrl, apiPath, destPath) {
    return new Promise((resolve, reject) => {
        const target = new URL(baseUrl + apiPath);
        const lib = target.protocol === 'https:' ? https : http;

        const req = lib.get({
            hostname: target.hostname,
            port: target.port || (target.protocol === 'https:' ? 443 : 80),
            path: target.pathname + target.search,
            timeout: 60000,
            headers: { 'x-web-secret': WEB_API_SECRET }
        }, (res) => {
            if (res.statusCode !== 200) {
                return reject(new Error(`Gagal download file (HTTP ${res.statusCode})`));
            }
            const fileStream = fs.createWriteStream(destPath);
            res.pipe(fileStream);
            fileStream.on('finish', () => fileStream.close(resolve));
            fileStream.on('error', reject);
        });

        req.on('timeout', () => {
            req.destroy();
            reject(new Error('Timeout saat mengunduh file dari VPS 2'));
        });
        req.on('error', reject);
    });
}

function cleanupFiles(paths) {
    for (const p of paths) {
        try {
            if (p && fs.existsSync(p)) fs.unlinkSync(p);
        } catch (_) {}
    }
}

async function sendHeartbeat(status = currentState, jobId = currentJobId) {
    // 1. Lapor ke VPS 2 (Web Studio)
    try {
        await requestJson(VPS2_BASE_URL, '/api/worker/heartbeat', 'POST', {
            workerId: 'github-cloud',
            workerType: 'github',
            status,
            currentJobId: jobId
        }, 10000);
    } catch (e) {
        console.warn('[HEARTBEAT VPS2 WARN]', e.message);
    }

    // 2. Lapor ke VPS 1 (Bot WA) agar VPS 1 tahu GitHub sedang ONLINE/OFFLINE tanpa perlu polling
    try {
        await requestJson(VPS1_BRIDGE_URL, '/api/wa-worker/heartbeat', 'POST', {
            workerId: 'github-cloud',
            workerType: 'github',
            workerName: 'GitHub Actions Cloud',
            status,
            currentJobId: jobId
        }, 10000);
    } catch (e) {
        console.warn('[HEARTBEAT VPS1 WARN]', e.message);
    }
}

async function processSingleJob(job) {
    currentState = 'busy';
    currentJobId = job.jobId;
    await sendHeartbeat('busy', job.jobId);

    const mediaPath = path.join(WORK_DIR, `in_${job.jobId}_media`);
    const audioPath = path.join(WORK_DIR, `in_${job.jobId}_audio`);
    const outWebp = path.join(WORK_DIR, `out_${job.jobId}.webp`);
    const outOgg = path.join(WORK_DIR, `out_${job.jobId}.ogg`);

    try {
        console.log(`[GH WORKER] Mengunduh media untuk ${job.jobId}...`);
        await downloadFile(VPS2_BASE_URL, `/api/worker/file/${encodeURIComponent(job.jobId)}?type=media`, mediaPath);

        if (job.hasAudioFile) {
            await downloadFile(VPS2_BASE_URL, `/api/worker/file/${encodeURIComponent(job.jobId)}?type=audio`, audioPath);
        }

        console.log(`[GH WORKER] Merender stiker ${job.jobId} dengan FFmpeg GitHub Cloud...`);
        const isVideo = String(job.mimeType || '').startsWith('video/');

        const conv = await processWebStickerJob({
            mediaPath,
            isVideo,
            audioPath: job.hasAudioFile ? audioPath : null,
            startSec: job.opts.startSec,
            durationSec: job.opts.durationSec,
            audioStartSec: job.opts.audioStartSec,
            maxDurLimit: job.opts.maxDurLimit,
            maxFpsLimit: job.opts.maxFpsLimit,
            cropBox: job.opts.cropBox,
            topText: job.opts.topText,
            bottomText: job.opts.bottomText,
            outWebpPath: outWebp,
            outOggPath: outOgg
        });

        const webpBase64 = fs.readFileSync(outWebp).toString('base64');
        const oggBase64 = (conv.hasAudio && fs.existsSync(outOgg))
            ? fs.readFileSync(outOgg).toString('base64')
            : null;

        console.log(`[GH WORKER] Mengirim hasil ${job.jobId} ke VPS 1 (Saluran WA)...`);
        const bridgeRes = await requestJson(VPS1_BRIDGE_URL, '/api/bridge/submit', 'POST', {
            ip: job.ip,
            webpBase64,
            oggBase64,
            isAnimated: conv.isAnimated,
            dimension: conv.dimension,
            audioDurationSec: conv.audioDurationSec,
            fps: conv.fps,
            renderedBy: 'GitHub Actions Cloud'
        }, 60000);

        if (bridgeRes.data && bridgeRes.data.ok) {
            await requestJson(VPS2_BASE_URL, '/api/worker/complete', 'POST', {
                jobId: job.jobId,
                ok: true,
                code: bridgeRes.data.code,
                channelUrl: bridgeRes.data.channelUrl
            }, 15000);
            console.log(`[GH WORKER] Selesai ${job.jobId} -> Kode: ${bridgeRes.data.code}`);
        } else {
            throw new Error(bridgeRes.data?.error || 'Gagal mengirim ke Saluran WA di VPS 1');
        }
    } catch (err) {
        console.error(`[GH WORKER ERROR] ${job.jobId}:`, err.message);
        try {
            await requestJson(VPS2_BASE_URL, '/api/worker/complete', 'POST', {
                jobId: job.jobId,
                ok: false,
                error: err.message
            }, 15000);
        } catch (_) {}
    } finally {
        cleanupFiles([mediaPath, audioPath, outWebp, outOgg]);
        currentState = 'idle';
        currentJobId = null;
        await sendHeartbeat('idle', null);
    }
}

async function shutdownGracefully(reason) {
    if (isShuttingDown) return;
    isShuttingDown = true;
    console.log(`[GH WORKER] Mematikan runner (${reason})...`);
    await sendHeartbeat('offline', null);
    process.exit(0);
}

process.on('SIGTERM', () => shutdownGracefully('SIGTERM'));
process.on('SIGINT', () => shutdownGracefully('SIGINT'));

async function mainLoop() {
    console.log(`[GH WORKER] Online! Terhubung ke VPS 2: ${VPS2_BASE_URL}`);
    await sendHeartbeat('idle', null);

    const hbTimer = setInterval(() => {
        if (!isShuttingDown) sendHeartbeat(currentState, currentJobId);
    }, 6000);
    hbTimer.unref();

    let lastActiveTime = Date.now();

    while (!isShuttingDown) {
        try {
            const claimRes = await requestJson(VPS2_BASE_URL, '/api/worker/claim', 'POST', {}, 15000);
            const job = claimRes.data?.job || null;

            if (job) {
                await processSingleJob(job);
                lastActiveTime = Date.now();
                continue;
            }
        } catch (err) {
            console.warn('[GH WORKER CLAIM ERR]', err.message);
        }

        const idleElapsed = Date.now() - lastActiveTime;
        if (idleElapsed >= IDLE_TIMEOUT_MS) {
            await shutdownGracefully(`Idle selama ${Math.round(idleElapsed / 1000)} detik`);
            break;
        }

        await new Promise(r => setTimeout(r, 2000));
    }
}

mainLoop();