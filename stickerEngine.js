const fs = require('fs');
const path = require('path');
const os = require('os');
const { exec } = require('child_process');

const MAX_STICKER_HARD_BYTES = 510000;
const PERF_LOG_PATH = path.join(__dirname, 'sticker_perf.log');

function getSystemMetrics() {
    const load = os.loadavg().map(n => n.toFixed(2)).join(', ');
    const freeMb = Math.round(os.freemem() / 1024 / 1024);
    const totalMb = Math.round(os.totalmem() / 1024 / 1024);
    const cpuCount = os.cpus()?.length || 1;
    return `LoadAvg=[${load}] (${cpuCount} vCPU) | FreeRAM=${freeMb}/${totalMb}MB`;
}

function appendPerfLog(jobTag, message) {
    const ts = new Date().toLocaleString('id-ID', { timeZone: 'Asia/Jakarta', hour12: false });
    const line = `[${ts} WIB] [${jobTag}] ${message}`;
    console.log(line);
}

function runExec(cmd, jobTag = 'CMD', stepLabel = 'exec') {
    const t0 = Date.now();
    appendPerfLog(jobTag, `START ${stepLabel} | ${getSystemMetrics()}`);

    return new Promise((resolve, reject) => {
        exec(cmd, { maxBuffer: 40 * 1024 * 1024 }, (err, stdout, stderr) => {
            const elapsedMs = Date.now() - t0;
            if (err) {
                appendPerfLog(jobTag, `ERROR ${stepLabel} (${elapsedMs}ms) | ${err.message}`);
                return reject(new Error(stderr || err.message));
            }
            appendPerfLog(jobTag, `DONE  ${stepLabel} | WallTime=${elapsedMs}ms`);
            resolve(stdout);
        });
    });
}

function probeMedia(filePath) {
    return new Promise((resolve) => {
        exec(
            `ffprobe -v error -show_entries format=duration -show_entries stream=codec_type,width,height -of json "${filePath}"`,
            (err, stdout) => {
                if (err) return resolve({ duration: 0, hasAudio: false, width: 0, height: 0 });
                try {
                    const info = JSON.parse(stdout);
                    const duration = parseFloat(info?.format?.duration) || 0;
                    const streams = Array.isArray(info?.streams) ? info.streams : [];
                    const hasAudio = streams.some(s => s.codec_type === 'audio');
                    const vStream = streams.find(s => s.codec_type === 'video') || {};
                    resolve({
                        duration,
                        hasAudio,
                        width: Number(vStream.width) || 0,
                        height: Number(vStream.height) || 0
                    });
                } catch (e) {
                    resolve({ duration: 0, hasAudio: false, width: 0, height: 0 });
                }
            }
        );
    });
}

function wrapDrawtextLines(rawText, maxCharsPerLine = 18, maxLines = 3) {
    const words = String(rawText || '').trim().split(/\s+/).filter(Boolean);
    if (words.length === 0) return [];
    const lines = [];
    let current = '';
    for (const w of words) {
        if (!current) {
            current = w;
        } else if ((current + ' ' + w).length <= maxCharsPerLine) {
            current += ' ' + w;
        } else {
            lines.push(current);
            current = w;
        }
    }
    if (current) lines.push(current);
    return lines.slice(0, maxLines);
}

function escapeFfmpegDrawtext(str) {
    return String(str || '')
        .replace(/\\/g, '\\\\')
        .replace(/:/g, '\\:')
        .replace(/'/g, '\u2019')
        .replace(/%/g, '\\%')
        .replace(/\[/g, '\\[')
        .replace(/\]/g, '\\]');
}

function findBoldFontOpt() {
    const fontCandidates = [
        '/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf',
        '/usr/share/fonts/truetype/liberation/LiberationSans-Bold.ttf',
        '/usr/share/fonts/truetype/freefont/FreeSansBold.ttf'
    ];
    const found = fontCandidates.find(f => fs.existsSync(f));
    return found ? `:fontfile='${found}'` : '';
}

function getStickerTextFilter(topText, bottomText, targetDim) {
    const filters = [];
    const fontSize = Math.max(16, Math.round(targetDim * 0.095));
    const borderW = Math.max(2, Math.round(fontSize * 0.13));
    const lineGap = Math.round(fontSize * 1.15);
    const margin = Math.max(8, Math.round(targetDim * 0.04));
    const fontOpt = findBoldFontOpt();

    if (topText && topText.trim()) {
        const topLines = wrapDrawtextLines(topText, 18, 3);
        topLines.forEach((line, idx) => {
            const safe = escapeFfmpegDrawtext(line);
            const yPos = margin + idx * lineGap;
            filters.push(
                `drawtext=text='${safe}'${fontOpt}:fontcolor=white:fontsize=${fontSize}:borderw=${borderW}:bordercolor=black:x=(w-text_w)/2:y=${yPos}`
            );
        });
    }

    if (bottomText && bottomText.trim()) {
        const botLines = wrapDrawtextLines(bottomText, 18, 3);
        const totalLines = botLines.length;
        botLines.forEach((line, idx) => {
            const safe = escapeFfmpegDrawtext(line);
            const revIdx = totalLines - 1 - idx;
            const yPos = `h-text_h-${margin + revIdx * lineGap}`;
            filters.push(
                `drawtext=text='${safe}'${fontOpt}:fontcolor=white:fontsize=${fontSize}:borderw=${borderW}:bordercolor=black:x=(w-text_w)/2:y=${yPos}`
            );
        });
    }

    return filters.length > 0 ? ',' + filters.join(',') : '';
}

function buildFreeCropAndScaleFilter(cropBox, targetDim) {
    let cropPart = '';
    if (cropBox && typeof cropBox === 'object') {
        const x = Math.max(0, Math.min(0.95, Number(cropBox.x) || 0));
        const y = Math.max(0, Math.min(0.95, Number(cropBox.y) || 0));
        const w = Math.max(0.05, Math.min(1 - x, Number(cropBox.w) || 1));
        const h = Math.max(0.05, Math.min(1 - y, Number(cropBox.h) || 1));
        cropPart = `crop=trunc(iw*${w.toFixed(4)}/2)*2:trunc(ih*${h.toFixed(4)}/2)*2:trunc(iw*${x.toFixed(4)}):trunc(ih*${y.toFixed(4)}),`;
    }
    return `${cropPart}scale='if(gte(iw,ih),${targetDim},-2)':'if(gte(iw,ih),-2,${targetDim})',pad=${targetDim}:${targetDim}:(${targetDim}-iw)/2:(${targetDim}-ih)/2:color=0x00000000`;
}

async function extractAudioToOpus(audioInputPath, outOggPath, startSec = 0, durationSec = 6, jobTag = 'AUDIO') {
    const ssFlag = startSec > 0 ? `-ss ${startSec}` : '';
    const cmd = `ffmpeg -y ${ssFlag} -i "${audioInputPath}" -t ${durationSec} -vn -c:a libopus -b:a 48k -ac 1 -ar 48000 -application voip "${outOggPath}"`;
    try {
        await runExec(cmd, jobTag, `extractAudioToOpus(dur=${durationSec}s)`);
        if (fs.existsSync(outOggPath) && fs.statSync(outOggPath).size > 100) {
            const p = await probeMedia(outOggPath);
            return {
                hasAudio: true,
                audioDurationSec: Math.max(1, Math.round(p.duration || durationSec))
            };
        }
    } catch (_) {}
    return { hasAudio: false, audioDurationSec: 1 };
}

async function processWebStickerJob({
    mediaPath,
    isVideo,
    audioPath,
    startSec = 0,
    durationSec = 5,
    audioStartSec = 0,
    maxDurLimit = 10,
    maxFpsLimit = 15,
    cropBox = null,
    topText = '',
    bottomText = '',
    outWebpPath,
    outOggPath
}) {
    const jobTag = `GH-${Date.now().toString().slice(-5)}`;
    const jobStart = Date.now();
    const inSizeKb = fs.existsSync(mediaPath) ? Math.round(fs.statSync(mediaPath).size / 1024) : 0;

    appendPerfLog(jobTag, `MULAI JOB | Type=${isVideo ? 'VIDEO' : 'IMAGE'} | InputSize=${inSizeKb}KB | ReqDur=${durationSec}s | MaxFPS=${maxFpsLimit}`);

    const hardDur = Math.max(1, Math.min(Number(maxDurLimit) || 10, 30));
    const hardFps = Math.max(5, Math.min(Number(maxFpsLimit) || 15, 24));

    const mediaProbe = await probeMedia(mediaPath);
    const hasCustomAudio = Boolean(audioPath && fs.existsSync(audioPath));

    // KASUS 1: FOTO + MP3 TERPISAH => STIKER BERSUARA
    if (!isVideo && hasCustomAudio) {
        const audioProbe = await probeMedia(audioPath);
        const safeAStart = (audioProbe.duration > 0 && audioStartSec >= audioProbe.duration) ? 0 : Math.max(0, Number(audioStartSec) || 0);
        const availAudioDur = audioProbe.duration > 0 ? Math.max(1, audioProbe.duration - safeAStart) : (Number(durationSec) || 5);
        const safeDur = Math.max(1, Math.min(Number(durationSec) || 5, hardDur, availAudioDur));

        const steps = [
            { dim: 224, q: 75 },
            { dim: 184, q: 58 },
            { dim: 144, q: 42 }
        ];

        let finalDim = 224;
        for (let i = 0; i < steps.length; i++) {
            const st = steps[i];
            const baseScale = buildFreeCropAndScaleFilter(cropBox, st.dim);
            const txtFilter = getStickerTextFilter(topText, bottomText, st.dim);
            const vf = `${baseScale}${txtFilter},fps=2,format=yuva420p`;
            await runExec(
                `ffmpeg -y -loop 1 -t ${safeDur} -i "${mediaPath}" -vf "${vf}" ` +
                `-vcodec libwebp -lossless 0 -compression_level 3 -q:v ${st.q} -loop 0 -preset default -an "${outWebpPath}"`,
                jobTag,
                `PhotoSound-Step${i + 1}(dim=${st.dim},q=${st.q})`
            );
            finalDim = st.dim;
            if (fs.existsSync(outWebpPath) && fs.statSync(outWebpPath).size <= MAX_STICKER_HARD_BYTES) break;
        }

        const audioRes = await extractAudioToOpus(audioPath, outOggPath, safeAStart, safeDur, jobTag);
        appendPerfLog(jobTag, `SELESAI (${Date.now() - jobStart}ms)`);
        return {
            isAnimated: true,
            hasAudio: audioRes.hasAudio,
            dimension: finalDim,
            audioDurationSec: audioRes.audioDurationSec,
            fps: 2
        };
    }

    // KASUS 2: FOTO STATIS (TANPA MP3)
    if (!isVideo && !hasCustomAudio) {
        const presets = [
            { dim: 512, q: 82 },
            { dim: 448, q: 68 },
            { dim: 360, q: 52 }
        ];
        let finalDim = 512;
        for (let i = 0; i < presets.length; i++) {
            const st = presets[i];
            const baseScale = buildFreeCropAndScaleFilter(cropBox, st.dim);
            const txtFilter = getStickerTextFilter(topText, bottomText, st.dim);
            const vf = `${baseScale}${txtFilter},format=rgba`;
            await runExec(
                `ffmpeg -y -i "${mediaPath}" -vf "${vf}" -vcodec libwebp -lossless 0 -compression_level 3 -q:v ${st.q} "${outWebpPath}"`,
                jobTag,
                `PhotoStatic-Step${i + 1}(dim=${st.dim},q=${st.q})`
            );
            finalDim = st.dim;
            if (fs.existsSync(outWebpPath) && fs.statSync(outWebpPath).size <= MAX_STICKER_HARD_BYTES) break;
        }
        appendPerfLog(jobTag, `SELESAI (${Date.now() - jobStart}ms)`);
        return {
            isAnimated: false,
            hasAudio: false,
            dimension: finalDim,
            audioDurationSec: 1,
            fps: 1
        };
    }

    // KASUS 3: VIDEO
    const safeStart = (mediaProbe.duration > 0 && startSec >= mediaProbe.duration) ? 0 : Math.max(0, Number(startSec) || 0);
    const maxAvailDur = mediaProbe.duration > 0 ? Math.max(0.5, mediaProbe.duration - safeStart) : (Number(durationSec) || 5);
    const safeDur = Math.max(0.5, Math.min(Number(durationSec) || 5, hardDur, maxAvailDur));
    const ssFlag = safeStart > 0 ? `-ss ${safeStart}` : '';

    const ladder = [
        { dim: 224, fps: hardFps, q: 68 },
        { dim: 192, fps: hardFps, q: 56 },
        { dim: 168, fps: Math.min(hardFps, 12), q: 46 },
        { dim: 144, fps: Math.min(hardFps, 10), q: 38 },
        { dim: 120, fps: Math.min(hardFps, 8),  q: 30 }
    ];

    let finalDim = ladder[0].dim;
    let finalFps = hardFps;
    for (let i = 0; i < ladder.length; i++) {
        const st = ladder[i];
        const baseScale = buildFreeCropAndScaleFilter(cropBox, st.dim);
        const txtFilter = getStickerTextFilter(topText, bottomText, st.dim);
        const vf = `fps=${st.fps},${baseScale}${txtFilter},format=yuva420p`;
        await runExec(
            `ffmpeg -y ${ssFlag} -i "${mediaPath}" -t ${safeDur} -vf "${vf}" ` +
            `-vcodec libwebp -lossless 0 -compression_level 3 -q:v ${st.q} -loop 0 -preset default -an -fps_mode passthrough "${outWebpPath}"`,
            jobTag,
            `VideoLadder-Iter${i + 1}(dim=${st.dim},fps=${st.fps},q=${st.q},dur=${safeDur}s)`
        );
        finalDim = st.dim;
        finalFps = st.fps;
        if (fs.existsSync(outWebpPath) && fs.statSync(outWebpPath).size <= MAX_STICKER_HARD_BYTES) break;
    }

    let audioRes = { hasAudio: false, audioDurationSec: Math.max(1, Math.round(safeDur)) };
    if (hasCustomAudio) {
        const audioProbe = await probeMedia(audioPath);
        const safeAStart = (audioProbe.duration > 0 && audioStartSec >= audioProbe.duration) ? 0 : Math.max(0, Number(audioStartSec) || 0);
        audioRes = await extractAudioToOpus(audioPath, outOggPath, safeAStart, safeDur, jobTag);
    } else if (mediaProbe.hasAudio) {
        audioRes = await extractAudioToOpus(mediaPath, outOggPath, safeStart, safeDur, jobTag);
    }

    appendPerfLog(jobTag, `SELESAI TOTAL (${Date.now() - jobStart}ms)`);
    return {
        isAnimated: true,
        hasAudio: audioRes.hasAudio,
        dimension: finalDim,
        audioDurationSec: audioRes.audioDurationSec,
        fps: finalFps
    };
}

module.exports = {
    processWebStickerJob,
    PERF_LOG_PATH
};