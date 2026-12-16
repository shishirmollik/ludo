export interface CompressedMediaResult {
  blob: Blob;
  mimeType: string;
  durationSec?: number;
  compressed: boolean;
}

export function getUncroppedDimensions(
  width: number,
  height: number,
  maxLongSide: number
): { width: number; height: number } {
  if (width <= 0 || height <= 0) {
    return { width: 540, height: 720 };
  }
  const scale = Math.min(1, maxLongSide / Math.max(width, height));
  return {
    width: Math.max(2, Math.round((width * scale) / 2) * 2),
    height: Math.max(2, Math.round((height * scale) / 2) * 2),
  };
}

/**
 * Compresses an image blob uncropped to maxLongSide (default 960px) and JPEG quality (default 0.72)
 * so Firestore upload/download consumes ~10x fewer read/write units.
 */
export async function compressImageBlob(
  blob: Blob,
  maxLongSide = 960,
  quality = 0.72
): Promise<CompressedMediaResult> {
  const rawMime = (blob.type || 'image/jpeg').split(';')[0].trim().toLowerCase();
  if (rawMime === 'image/gif') {
    return { blob, mimeType: rawMime, compressed: false };
  }

  const objectUrl = URL.createObjectURL(blob);
  try {
    let source: CanvasImageSource | null = null;
    let natW = 0;
    let natH = 0;

    try {
      const img = await new Promise<HTMLImageElement>((resolve, reject) => {
        const el = new Image();
        el.onload = () => resolve(el);
        el.onerror = () => reject(new Error('Image decode failed'));
        el.src = objectUrl;
      });
      natW = img.naturalWidth || img.width;
      natH = img.naturalHeight || img.height;
      source = img;
    } catch {
      if (typeof createImageBitmap === 'function') {
        const bmp = await createImageBitmap(blob);
        natW = bmp.width;
        natH = bmp.height;
        source = bmp;
      }
    }

    if (!source || !natW || !natH) {
      return { blob, mimeType: rawMime, compressed: false };
    }

    const { width, height } = getUncroppedDimensions(natW, natH, maxLongSide);
    const needsResize = width < natW || height < natH;
    // If image is already small enough and under ~110 KB, skip extra re-encoding
    if (!needsResize && blob.size <= 110 * 1024) {
      return { blob, mimeType: rawMime, compressed: false };
    }

    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d');
    if (!ctx) {
      return { blob, mimeType: rawMime, compressed: false };
    }

    ctx.fillStyle = '#09090b';
    ctx.fillRect(0, 0, width, height);
    ctx.drawImage(source, 0, 0, width, height);
    if ('close' in source && typeof (source as ImageBitmap).close === 'function') {
      (source as ImageBitmap).close();
    }

    const outBlob = await new Promise<Blob | null>((resolve) => {
      canvas.toBlob((res) => resolve(res), 'image/jpeg', quality);
    });

    if (outBlob && outBlob.size > 0 && (needsResize || outBlob.size < blob.size)) {
      return {
        blob: outBlob,
        mimeType: 'image/jpeg',
        compressed: true,
      };
    }

    return { blob, mimeType: rawMime, compressed: false };
  } catch {
    return { blob, mimeType: rawMime, compressed: false };
  } finally {
    URL.revokeObjectURL(objectUrl);
  }
}

/**
 * Downscales and compresses gallery videos larger than ~1.3 MB (up to 45s) to max 540px long side @ ~500kbps.
 * Falls back cleanly to the original video if browser captureStream/MediaRecorder is unsupported or duration is long.
 */
export async function compressVideoBlobIfNeeded(
  blob: Blob,
  mimeType: string,
  options: { maxLongSide?: number; videoBitsPerSecond?: number; minBytesToCompress?: number } = {}
): Promise<CompressedMediaResult> {
  const maxLongSide = options.maxLongSide ?? 540;
  const videoBitsPerSecond = options.videoBitsPerSecond ?? 500_000;
  const minBytesToCompress = options.minBytesToCompress ?? 1_300_000;
  const cleanMime = (mimeType || blob.type || 'video/mp4').split(';')[0].trim().toLowerCase();

  if (
    blob.size <= minBytesToCompress ||
    typeof MediaRecorder === 'undefined' ||
    typeof HTMLCanvasElement === 'undefined'
  ) {
    return { blob, mimeType: cleanMime, compressed: false };
  }

  const objectUrl = URL.createObjectURL(blob);
  const videoEl = document.createElement('video');
  videoEl.muted = true;
  videoEl.defaultMuted = true;
  videoEl.playsInline = true;
  videoEl.preload = 'auto';
  videoEl.src = objectUrl;

  let canvasStream: MediaStream | null = null;
  let elStream: MediaStream | null = null;
  let drawTimer: number | null = null;

  try {
    await new Promise<void>((resolve, reject) => {
      const timeout = window.setTimeout(() => reject(new Error('Metadata timeout')), 8000);
      videoEl.onloadedmetadata = () => {
        window.clearTimeout(timeout);
        resolve();
      };
      videoEl.onerror = () => {
        window.clearTimeout(timeout);
        reject(new Error('Video load error'));
      };
    });

    const duration = Number.isFinite(videoEl.duration) ? videoEl.duration : 0;
    const vw = videoEl.videoWidth;
    const vh = videoEl.videoHeight;

    // Allow compressing longer clips (up to 90s) when raw size exceeds ~9MB so it fits under 10MB Firestore cap
    const maxCompressSec = blob.size > 8_500_000 ? 90 : 45;
    if (vw <= 0 || vh <= 0 || duration <= 0 || duration > maxCompressSec) {
      return {
        blob,
        mimeType: cleanMime,
        durationSec: duration > 0 ? Math.round(duration) : undefined,
        compressed: false,
      };
    }

    const targetSide = blob.size > 9_000_000 ? Math.min(maxLongSide, 480) : maxLongSide;
    const { width, height } = getUncroppedDimensions(vw, vh, targetSide);
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d');
    if (!ctx || typeof canvas.captureStream !== 'function') {
      return { blob, mimeType: cleanMime, durationSec: Math.round(duration), compressed: false };
    }

    canvasStream = canvas.captureStream(20);
    const tracks: MediaStreamTrack[] = [...canvasStream.getVideoTracks()];
    if (tracks.length === 0) {
      return { blob, mimeType: cleanMime, durationSec: Math.round(duration), compressed: false };
    }

    try {
      const capFn = (videoEl as HTMLVideoElement & { captureStream?: () => MediaStream; mozCaptureStream?: () => MediaStream }).captureStream
        || (videoEl as HTMLVideoElement & { mozCaptureStream?: () => MediaStream }).mozCaptureStream;
      if (typeof capFn === 'function') {
        elStream = capFn.call(videoEl);
        elStream?.getAudioTracks().forEach((t) => tracks.push(t));
      }
    } catch {
      // keep video-only track if audio capture unavailable
    }

    const recordingStream = new MediaStream(tracks);
    const preferredTypes = [
      'video/webm;codecs=vp8,opus',
      'video/webm;codecs=vp8',
      'video/webm',
      'video/mp4;codecs=avc1.42E01E,mp4a.40.2',
      'video/mp4;codecs=h264,aac',
      'video/mp4',
    ];
    const supportedMime =
      preferredTypes.find(
        (t) => typeof MediaRecorder.isTypeSupported === 'function' && MediaRecorder.isTypeSupported(t)
      ) || '';

    const chunks: Blob[] = [];
    let recorder: MediaRecorder;
    try {
      recorder = new MediaRecorder(recordingStream, {
        ...(supportedMime ? { mimeType: supportedMime } : {}),
        videoBitsPerSecond,
        audioBitsPerSecond: 40_000,
      });
    } catch {
      recorder = supportedMime
        ? new MediaRecorder(recordingStream, { mimeType: supportedMime })
        : new MediaRecorder(recordingStream);
    }

    recorder.ondataavailable = (ev) => {
      if (ev.data && ev.data.size > 0) chunks.push(ev.data);
    };

    const donePromise = new Promise<Blob>((resolve, reject) => {
      const hardTimeout = window.setTimeout(() => {
        if (recorder.state !== 'inactive') {
          try {
            recorder.stop();
          } catch {
            // ignore
          }
        }
        reject(new Error('Compression timeout'));
      }, Math.min(85_000, Math.ceil(duration * 1000) + 8_000));

      recorder.onstop = () => {
        window.clearTimeout(hardTimeout);
        const outMime = (recorder.mimeType || supportedMime || 'video/webm').split(';')[0].trim();
        resolve(new Blob(chunks, { type: outMime || 'video/webm' }));
      };
      recorder.onerror = () => {
        window.clearTimeout(hardTimeout);
        reject(new Error('Recorder failed'));
      };
    });

    ctx.fillStyle = '#09090b';
    ctx.fillRect(0, 0, width, height);
    ctx.drawImage(videoEl, 0, 0, width, height);

    drawTimer = window.setInterval(() => {
      if (!videoEl.paused && !videoEl.ended) {
        ctx.drawImage(videoEl, 0, 0, width, height);
      }
    }, 50);

    recorder.start(400);
    await videoEl.play();

    await new Promise<void>((resolve) => {
      videoEl.onended = () => resolve();
    });

    if (drawTimer !== null) {
      clearInterval(drawTimer);
      drawTimer = null;
    }

    if (recorder.state !== 'inactive') {
      recorder.stop();
    }

    const outBlob = await donePromise;
    if (outBlob.size > 0 && outBlob.size < blob.size) {
      const outMime = outBlob.type.split(';')[0].trim() || 'video/webm';
      return {
        blob: outBlob,
        mimeType: outMime,
        durationSec: Math.max(1, Math.round(duration)),
        compressed: true,
      };
    }

    return {
      blob,
      mimeType: cleanMime,
      durationSec: Math.max(1, Math.round(duration)),
      compressed: false,
    };
  } catch {
    return { blob, mimeType: cleanMime, compressed: false };
  } finally {
    if (drawTimer !== null) clearInterval(drawTimer);
    try {
      videoEl.pause();
      videoEl.removeAttribute('src');
      videoEl.load();
    } catch {
      // ignore
    }
    canvasStream?.getTracks().forEach((t) => t.stop());
    elStream?.getTracks().forEach((t) => t.stop());
    URL.revokeObjectURL(objectUrl);
  }
}
