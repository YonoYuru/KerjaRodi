const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');
const { processWebStickerJob } = require('./stickerEngine');

const VPS2_BASE_URL = (process.env.VPS2_BASE_URL || '').replace(/\/+$/, '');
const VPS1_BRIDGE_URL = (process.env.VPS1_BRIDGE_URL || '').replace(/\/+$/, '');
const WEB_API_SECRET = process.env.WEB_API_SECRET || '';
const IDLE_TIMEOUT_MS = (Number(process.env.IDLE_TIMEOUT_SEC) || 240) * 1000;

if (!VPS2_BASE_URL || !VPS1_BRIDGE_URL || !WEB_API_SECRET) {
    console.error('[FATAL] Secrets VPS2_BASE_URL, VPS1_BRIDGE_URL, atau WEB_API_SECRET belum diset!');
    process.exit(1);
}

const WORK_DIR = path.join(__dirname, 'temp_gh_worker');
if (!fs.existsSync(WORK_DIR)) fs.mkdirSync(WORK_DIR, { recursive: true });

function sleep(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
}

function cleanupFiles(paths) {
    for (const p of paths) {
        try {
            if (p && fs.existsSync(p)) fs.unlinkSync(p);
        } catch (_) {}
    }
}

function httpJsonRequest(baseUrl, apiPath, method = 'GET', payload = null, timeoutMs = 45000) {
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
            res.on('data', chunk => { raw += chunk; });
            res.on('end', () => {
                try {
                    const parsed = raw ? JSON.parse(raw) : {};
                    resolve({ statusCode: res.statusCode || 200, data: parsed });
                } catch (e) {
                    reject(new Error(`Respon JSON tidak valid dari ${apiPath}: ${raw.slice(0, 120)}`));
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

function downloadFileFromVps2(apiPath, destPath) {
    return new Promise((resolve, reject) => {
        const target = new URL(VPS2_BASE_URL + apiPath);
        const lib = target.protocol === 'https:' ? https : http;

        const req = lib.get({
            hostname: target.hostname,
            port: target.port || (target.protocol === 'https:' ? 443 : 80),
            path: target.pathname + target.search,
            timeout: 60000,
            headers: { 'x-web-secret': WEB_API_SECRET }
        }, (res) => {
            if (res.statusCode !== 200) {
                res.resume();
                return reject(new Error(`Gagal download file (${res.statusCode}) dari ${apiPath}`));
            }
            const fileStream = fs.createWriteStream(destPath);
            res.pipe(fileStream);
            fileStream.on('finish', () => {
                fileStream.close();
                resolve();
            });
            fileStream.on('error', reject);
        });

        req.on('timeout', () => {
            req.destroy();
            reject(new Error(`Timeout download ${apiPath}`));
        });
        req.on('error', reject);
    });
}

async function sendHeartbeat(status = 'idle', currentJobId = null) {
    try {
        await httpJsonRequest(VPS2_BASE_URL, '/api/worker/heartbeat', 'POST', {
            worker: 'GitHub Actions',
            status,
            currentJobId
        }, 10000);
    } catch (err) {
        console.warn('[HEARTBEAT WARN]', err.message);
    }
}

async function executeJob(job) {
    const { jobId, ip, mimeType, hasAudioFile, opts } = job;
    const mediaPath = path.join(WORK_DIR, `in_${jobId}.bin`);
    const audioPath = hasAudioFile ? path.join(WORK_DIR, `aud_${jobId}.bin`) : null;
    const outWebp = path.join(WORK_DIR, `out_${jobId}.webp`);
    const outOgg = path.join(WORK_DIR, `out_${jobId}.ogg`);

    try {
        console.log(`\n[CLAIM] Memproses Job #${jobId} (IP: ${ip})...`);
        await sendHeartbeat('busy', jobId);

        // 1. Download file mentah dari VPS 2
        await downloadFileFromVps2(`/api/worker/file/${encodeURIComponent(jobId)}?type=media`, mediaPath);
        if (hasAudioFile && audioPath) {
            await downloadFileFromVps2(`/api/worker/file/${encodeURIComponent(jobId)}?type=audio`, audioPath);
        }

        // 2. Render FFmpeg di CPU GitHub Actions
        const isVideo = String(mimeType || '').startsWith('video/');
        const conv = await processWebStickerJob({
            mediaPath,
            isVideo,
            audioPath,
            startSec: opts.startSec,
            durationSec: opts.durationSec,
            audioStartSec: opts.audioStartSec,
            maxDurLimit: opts.maxDurLimit,
            maxFpsLimit: opts.maxFpsLimit,
            cropBox: opts.cropBox,
            topText: opts.topText,
            bottomText: opts.bottomText,
            outWebpPath: outWebp,
            outOggPath: outOgg
        });

        // 3. Submit hasil jadi langsung ke VPS 1 (Saluran WA)
        const webpBase64 = fs.readFileSync(outWebp).toString('base64');
        const oggBase64 = (conv.hasAudio && fs.existsSync(outOgg))
            ? fs.readFileSync(outOgg).toString('base64')
            : null;

        const bridgeRes = await httpJsonRequest(VPS1_BRIDGE_URL, '/api/bridge/submit', 'POST', {
            ip,
            webpBase64,
            oggBase64,
            isAnimated: conv.isAnimated,
            dimension: conv.dimension,
            audioDurationSec: conv.audioDurationSec,
            fps: conv.fps,
            renderedBy: 'GitHub Actions Cloud'
        }, 60000);

        // 4. Lapor ke VPS 2 agar riwayat user ter-update (kode stiker atau error)
        if (bridgeRes.data && bridgeRes.data.ok) {
            await httpJsonRequest(VPS2_BASE_URL, '/api/worker/complete', 'POST', {
                jobId,
                ok: true,
                code: bridgeRes.data.code,
                channelUrl: bridgeRes.data.channelUrl,
                processedBy: 'GitHub Actions'
            }, 15000);
            console.log(`[DONE] Job #${jobId} berhasil! Kode: ${bridgeRes.data.code}`);
        } else {
            const errMsg = bridgeRes.data?.error || 'Gagal mengirim stiker ke Saluran WA.';
            await httpJsonRequest(VPS2_BASE_URL, '/api/worker/complete', 'POST', {
                jobId,
                ok: false,
                error: errMsg,
                processedBy: 'GitHub Actions'
            }, 15000);
            console.error(`[FAIL] Job #${jobId} ditolak VPS 1: ${errMsg}`);
        }
    } catch (err) {
        console.error(`[ERROR] Job #${jobId} gagal:`, err.message);
        try {
            await httpJsonRequest(VPS2_BASE_URL, '/api/worker/complete', 'POST', {
                jobId,
                ok: false,
                error: err.message,
                processedBy: 'GitHub Actions'
            }, 15000);
        } catch (_) {}
    } finally {
        cleanupFiles([mediaPath, audioPath, outWebp, outOgg]);
    }
}

async function mainLoop() {
    console.log(`[GITHUB WORKER] Aktif! Target VPS 2: ${VPS2_BASE_URL}`);
    let lastActiveTime = Date.now();

    while (true) {
        try {
            await sendHeartbeat('idle', null);
            const claimRes = await httpJsonRequest(VPS2_BASE_URL, '/api/worker/claim', 'POST', {
                worker: 'GitHub Actions'
            }, 15000);

            if (claimRes.data && claimRes.data.ok && claimRes.data.job) {
                await executeJob(claimRes.data.job);
                lastActiveTime = Date.now();
                continue; // Langsung cek antrean berikutnya tanpa jeda
            }
        } catch (err) {
            console.warn('[POLL WARN]', err.message);
        }

        const idleElapsed = Date.now() - lastActiveTime;
        if (idleElapsed >= IDLE_TIMEOUT_MS) {
            console.log(`[SHUTDOWN] Tidak ada task selama ${Math.round(idleElapsed / 1000)} detik. Mematikan runner.`);
            await sendHeartbeat('offline', null);
            break;
        }

        await sleep(2500);
    }
}

mainLoop();