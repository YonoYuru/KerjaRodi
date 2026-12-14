const fs = require('fs');
const { exec } = require('child_process');
const WebP = require('node-webpmux');

function runExec(cmd) {
    return new Promise((resolve, reject) => {
        exec(cmd, { maxBuffer: 20 * 1024 * 1024 }, (err, stdout, stderr) => {
            if (err) return reject(new Error(stderr || err.message));
            resolve(stdout);
        });
    });
}

function probeMediaDurationSec(filePath) {
    return new Promise((resolve) => {
        exec(
            `ffprobe -v error -show_entries format=duration -of default=noprint_wrappers=1:nokey=1 "${filePath}"`,
            (err, stdout) => {
                if (err) return resolve(0);
                const val = parseFloat(String(stdout || '').trim());
                resolve(!isNaN(val) && val > 0 ? val : 0);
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
        if (!current) current = w;
        else if ((current + ' ' + w).length <= maxCharsPerLine) current += ' ' + w;
        else {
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
        '/usr/share/fonts/truetype/freefont/FreeSansBold.ttf',
        'C\\:/Windows/Fonts/arialbd.ttf'
    ];
    const found = fontCandidates.find(f => fs.existsSync(f.replace('\\:', ':')));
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
        wrapDrawtextLines(topText, 18, 3).forEach((line, idx) => {
            const safe = escapeFfmpegDrawtext(line);
            filters.push(
                `drawtext=text='${safe}'${fontOpt}:fontcolor=white:fontsize=${fontSize}:borderw=${borderW}:bordercolor=black:x=(w-text_w)/2:y=${margin + idx * lineGap}`
            );
        });
    }

    if (bottomText && bottomText.trim()) {
        const botLines = wrapDrawtextLines(bottomText, 18, 3);
        botLines.forEach((line, idx) => {
            const safe = escapeFfmpegDrawtext(line);
            const revIdx = botLines.length - 1 - idx;
            filters.push(
                `drawtext=text='${safe}'${fontOpt}:fontcolor=white:fontsize=${fontSize}:borderw=${borderW}:bordercolor=black:x=(w-text_w)/2:y=h-text_h-${margin + revIdx * lineGap}`
            );
        });
    }

    return filters.length > 0 ? ',' + filters.join(',') : '';
}

function buildCropAndScaleFilter(cropBox, targetDim) {
    let cropPart = '';
    if (cropBox && typeof cropBox === 'object') {
        const cx = Math.max(0, Math.min(0.95, Number(cropBox.x) || 0));
        const cy = Math.max(0, Math.min(0.95, Number(cropBox.y) || 0));
        const cw = Math.max(0.05, Math.min(1 - cx, Number(cropBox.w) || 1));
        const ch = Math.max(0.05, Math.min(1 - cy, Number(cropBox.h) || 1));
        if (cx > 0.001 || cy > 0.001 || cw < 0.999 || ch < 0.999) {
            cropPart = `crop=iw*${cw}:ih*${ch}:iw*${cx}:ih*${cy},`;
        }
    }
    return `${cropPart}scale='if(gte(iw,ih),${targetDim},-2)':'if(gte(iw,ih),-2,${targetDim})',pad=${targetDim}:${targetDim}:(${targetDim}-iw)/2:(${targetDim}-ih)/2:color=0x00000000`;
}

async function addStickerExif(webpPath, packname = 'Yonru Web Sticker', author = 'Saluran WA') {
    const img = new WebP.Image();
    await img.load(webpPath);

    const json = {
        'sticker-pack-id': 'f635256e-4b03-48b0-a503-d33637268ccd',
        'sticker-pack-name': packname,
        'sticker-pack-publisher': author,
        'android-app-store-link': 'https://play.google.com/store/apps/details?id=com.whatsapp',
        'ios-app-store-link': 'https://itunes.apple.com/app/id310633997?mt=8',
        'emojis': ['🔊']
    };

    const exifAttr = Buffer.from([
        0x49, 0x49, 0x2A, 0x00, 0x08, 0x00, 0x00, 0x00,
        0x01, 0x00, 0x41, 0x57, 0x07, 0x00, 0x00, 0x00,
        0x00, 0x00, 0x16, 0x00, 0x00, 0x00
    ]);
    const jsonBuff = Buffer.from(JSON.stringify(json), 'utf-8');
    const exif = Buffer.concat([exifAttr, jsonBuff]);
    exif.writeUIntLE(jsonBuff.length, 14, 4);

    img.exif = exif;
    await img.save(webpPath);
}

async function extractAudioToOgg(audioSourcePath, outOggPath, startSec, durationSec) {
    const actualDur = await probeMediaDurationSec(audioSourcePath);
    const safeStart = (actualDur > 0 && startSec >= actualDur) ? 0 : Math.max(0, Number(startSec) || 0);
    const maxAvail = actualDur > 0 ? Math.max(0.5, actualDur - safeStart) : (Number(durationSec) || 5);
    const safeDur = Math.max(0.5, Math.min(Number(durationSec) || 5, maxAvail));
    const ssFlag = safeStart > 0 ? `-ss ${safeStart}` : '';

    try {
        await runExec(`ffmpeg -y ${ssFlag} -i "${audioSourcePath}" -t ${safeDur} -vn -c:a libopus -b:a 48k -ac 1 -ar 48000 -application voip "${outOggPath}"`);
        if (fs.existsSync(outOggPath) && fs.statSync(outOggPath).size > 100) {
            const probed = await probeMediaDurationSec(outOggPath);
            return {
                hasAudio: true,
                audioDurationSec: Math.max(1, Math.round(probed > 0 ? probed : safeDur))
            };
        }
    } catch (_) {}
    return { hasAudio: false, audioDurationSec: 0 };
}

async function processWebStickerJob(opts) {
    const {
        mediaPath,
        isVideo,
        preRendered = false,
        audioPath = null,
        startSec = 0,
        durationSec = 5,
        audioStartSec = 0,
        maxDurLimit = 10,
        maxFpsLimit = 15,
        fps = 10,
        quality = 'medium',
        maxTargetBytes = 350 * 1024,
        cropBox = null,
        topText = '',
        bottomText = '',
        outWebpPath,
        outOggPath
    } = opts;

    const targetBytes = Math.min(800 * 1024, Math.max(150 * 1024, Number(maxTargetBytes) || 450 * 1024));
    const safeMaxDur = Math.max(1, Math.min(Number(maxDurLimit) || 10, Number(durationSec) || 5));

    // 1. Jika file sudah di-render di browser client (preRendered)
    if (preRendered) {
        fs.copyFileSync(mediaPath, outWebpPath);
        await addStickerExif(outWebpPath);
        const buf = fs.readFileSync(outWebpPath);
        const isAnimated = buf.includes(Buffer.from('ANMF'));

        let audioInfo = { hasAudio: false, audioDurationSec: 0 };
        if (audioPath && fs.existsSync(audioPath)) {
            audioInfo = await extractAudioToOgg(audioPath, outOggPath, audioStartSec, safeMaxDur);
        }

        return {
            hasAudio: audioInfo.hasAudio,
            isAnimated: isAnimated || audioInfo.hasAudio,
            dimension: 512,
            audioDurationSec: audioInfo.audioDurationSec,
            fps: Math.max(1, Number(fps) || 10)
        };
    }

    // 2. Foto + Audio terpisah -> Stiker Suara
    if (!isVideo && audioPath && fs.existsSync(audioPath)) {
        const audioInfo = await extractAudioToOgg(audioPath, outOggPath, audioStartSec, safeMaxDur);
        const dur = audioInfo.hasAudio ? audioInfo.audioDurationSec : safeMaxDur;
        const baseDim = quality === 'low' ? 160 : (quality === 'high' ? 256 : 200);
        const baseQ = quality === 'low' ? 45 : (quality === 'high' ? 85 : 65);

        const vf = `${buildCropAndScaleFilter(cropBox, baseDim)}${getStickerTextFilter(topText, bottomText, baseDim)},fps=2,format=yuva420p`;
        await runExec(`ffmpeg -y -loop 1 -t ${dur} -i "${mediaPath}" -vf "${vf}" -vcodec libwebp -lossless 0 -compression_level 6 -q:v ${baseQ} -loop 0 -preset default -an "${outWebpPath}"`);

        let finalDim = baseDim;
        if (fs.existsSync(outWebpPath) && fs.statSync(outWebpPath).size > targetBytes) {
            finalDim = quality === 'low' ? 128 : 160;
            const vf2 = `${buildCropAndScaleFilter(cropBox, finalDim)}${getStickerTextFilter(topText, bottomText, finalDim)},fps=2,format=yuva420p`;
            await runExec(`ffmpeg -y -loop 1 -t ${dur} -i "${mediaPath}" -vf "${vf2}" -vcodec libwebp -lossless 0 -compression_level 6 -q:v 38 -loop 0 -preset default -an "${outWebpPath}"`);
        }

        await addStickerExif(outWebpPath);
        return {
            hasAudio: audioInfo.hasAudio,
            isAnimated: true,
            dimension: finalDim,
            audioDurationSec: audioInfo.audioDurationSec,
            fps: 2
        };
    }

    // 3. Foto statis biasa (tanpa audio)
    if (!isVideo) {
        const presets = quality === 'low'
            ? [{ dim: 320, q: 55 }, { dim: 256, q: 42 }, { dim: 200, q: 32 }]
            : (quality === 'high'
                ? [{ dim: 512, q: 92 }, { dim: 512, q: 80 }, { dim: 512, q: 68 }, { dim: 448, q: 62 }]
                : [{ dim: 512, q: 78 }, { dim: 448, q: 65 }, { dim: 384, q: 52 }]);

        let finalDim = presets[0].dim;
        for (const step of presets) {
            finalDim = step.dim;
            const vf = `${buildCropAndScaleFilter(cropBox, step.dim)}${getStickerTextFilter(topText, bottomText, step.dim)},format=rgba`;
            await runExec(`ffmpeg -y -i "${mediaPath}" -vf "${vf}" -vcodec libwebp -lossless 0 -q:v ${step.q} "${outWebpPath}"`);
            if (fs.existsSync(outWebpPath) && fs.statSync(outWebpPath).size <= targetBytes) break;
        }

        await addStickerExif(outWebpPath);
        return {
            hasAudio: false,
            isAnimated: false,
            dimension: finalDim,
            audioDurationSec: 0,
            fps: 1
        };
    }

    // 4. Video (dengan audio bawaan video atau audio pengganti)
    const actualVidDur = await probeMediaDurationSec(mediaPath);
    const safeStart = (actualVidDur > 0 && startSec >= actualVidDur) ? 0 : Math.max(0, Number(startSec) || 0);
    const maxAvail = actualVidDur > 0 ? Math.max(0.5, actualVidDur - safeStart) : safeMaxDur;
    const safeDur = Math.max(0.5, Math.min(safeMaxDur, maxAvail));
    const safeFps = Math.max(1, Math.min(Number(maxFpsLimit) || 15, Number(fps) || 10));
    const ssFlag = safeStart > 0 ? `-ss ${safeStart}` : '';

    const ladder = quality === 'low'
        ? [
            { dim: 160, fps: safeFps, q: 42 },
            { dim: 144, fps: safeFps, q: 34 },
            { dim: 128, fps: safeFps, q: 28 },
            { dim: 112, fps: Math.min(safeFps, 10), q: 24 }
        ]
        : (quality === 'high'
            ? [
                { dim: 400, fps: safeFps, q: 88 },
                { dim: 360, fps: safeFps, q: 80 },
                { dim: 320, fps: safeFps, q: 75 },
                { dim: 256, fps: safeFps, q: 78 },
                { dim: 240, fps: safeFps, q: 68 },
                { dim: 224, fps: safeFps, q: 58 },
                { dim: 200, fps: safeFps, q: 52 },
                { dim: 176, fps: safeFps, q: 44 },
                { dim: 152, fps: safeFps, q: 38 },
                { dim: 128, fps: Math.min(safeFps, 12), q: 32 }
            ]
            : [
                { dim: 200, fps: safeFps, q: 60 },
                { dim: 176, fps: safeFps, q: 48 },
                { dim: 160, fps: safeFps, q: 42 },
                { dim: 144, fps: Math.min(safeFps, 12), q: 36 },
                { dim: 128, fps: Math.min(safeFps, 10), q: 32 }
            ]);

    let finalDim = ladder[0].dim;
    let usedFps = ladder[0].fps;

    for (const step of ladder) {
        finalDim = step.dim;
        usedFps = step.fps;
        const vf = `fps=${step.fps},${buildCropAndScaleFilter(cropBox, step.dim)}${getStickerTextFilter(topText, bottomText, step.dim)},format=yuva420p`;
        await runExec(`ffmpeg -y ${ssFlag} -i "${mediaPath}" -t ${safeDur} -vf "${vf}" -vcodec libwebp -lossless 0 -compression_level 6 -q:v ${step.q} -loop 0 -preset default -an -fps_mode passthrough "${outWebpPath}"`);
        if (fs.existsSync(outWebpPath) && fs.statSync(outWebpPath).size <= targetBytes) break;
    }

    await addStickerExif(outWebpPath);

    let audioInfo = { hasAudio: false, audioDurationSec: 0 };
    if (audioPath && fs.existsSync(audioPath)) {
        audioInfo = await extractAudioToOgg(audioPath, outOggPath, audioStartSec, safeDur);
    } else {
        audioInfo = await extractAudioToOgg(mediaPath, outOggPath, safeStart, safeDur);
    }

    return {
        hasAudio: audioInfo.hasAudio,
        isAnimated: true,
        dimension: finalDim,
        audioDurationSec: audioInfo.audioDurationSec,
        fps: usedFps
    };
}

module.exports = {
    processWebStickerJob
};