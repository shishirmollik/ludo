import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  Camera,
  EyeOff,
  RefreshCw,
  Send,
  Square,
  Trash2,
  Video,
  Volume2,
  VolumeX,
  X,
  Zap,
  ZapOff,
} from 'lucide-react';

interface SnapchatCameraProps {
  vanishDefault: boolean;
  onClose: () => void;
  onSendMedia: (payload: {
    kind: 'photo' | 'video';
    blob?: Blob;
    dataUrl?: string;
    mimeType: string;
    caption: string;
    vanish: boolean;
    durationSec?: number;
  }) => Promise<void>;
}

const MAX_VIDEO_SECONDS = 30;
const MIN_ZOOM = 1.0;
const MAX_ZOOM = 4.0;

function isAppleMobileDevice(): boolean {
  if (typeof navigator === 'undefined') return false;
  return (
    /iPad|iPhone|iPod/i.test(navigator.userAgent) ||
    (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1)
  );
}

function getPortraitTargetSize(
  vw: number,
  vh: number,
  maxShort: number,
  maxLong: number
): { width: number; height: number } {
  if (vw <= 0 || vh <= 0) {
    return { width: maxShort, height: maxLong };
  }
  if (vh >= vw) {
    const scale = Math.min(1, maxShort / vw, maxLong / vh);
    return {
      width: Math.max(2, Math.round((vw * scale) / 2) * 2),
      height: Math.max(2, Math.round((vh * scale) / 2) * 2),
    };
  }
  const cropW = vh * (3 / 4);
  const scale = Math.min(1, maxShort / cropW, maxLong / vh);
  return {
    width: Math.max(2, Math.round((cropW * scale) / 2) * 2),
    height: Math.max(2, Math.round((vh * scale) / 2) * 2),
  };
}

export const SnapchatCamera: React.FC<SnapchatCameraProps> = ({
  vanishDefault,
  onClose,
  onSendMedia,
}) => {
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const recCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const recRafRef = useRef<number | null>(null);
  const recCanvasStreamRef = useRef<MediaStream | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const recorderRef = useRef<MediaRecorder | null>(null);
  const chunksRef = useRef<Blob[]>([]);

  const [facingMode, setFacingMode] = useState<'user' | 'environment'>('environment');
  const [captureMode, setCaptureMode] = useState<'photo' | 'video'>('photo');
  const [flashOn, setFlashOn] = useState(false);
  const [cameraError, setCameraError] = useState<string | null>(null);

  // Zoom state (1.0x -> 4.0x)
  const [zoom, setZoom] = useState(1.0);
  const zoomRef = useRef(1.0);

  // Recording state (both ref & state so pointerup never reads stale false)
  const [isRecording, setIsRecording] = useState(false);
  const isRecordingRef = useRef(false);
  const [recordSeconds, setRecordSeconds] = useState(0);
  const recordStartRef = useRef<number>(0);
  const holdTimerRef = useRef<number | null>(null);
  const isHoldingRef = useRef(false);
  const pointerStartRef = useRef<{ x: number; y: number; baseZoom: number } | null>(null);

  // Preview captured media (uses instant blob URL for rock-solid preview playback)
  const [captured, setCaptured] = useState<{
    kind: 'photo' | 'video';
    previewUrl: string;
    blob: Blob;
    mimeType: string;
    durationSec?: number;
  } | null>(null);
  const [videoPreviewFailed, setVideoPreviewFailed] = useState(false);
  const [caption, setCaption] = useState('');
  const [vanishSnap, setVanishSnap] = useState(vanishDefault);
  const [previewMuted, setPreviewMuted] = useState(true);
  const [sending, setSending] = useState(false);
  const [sendError, setSendError] = useState<string | null>(null);

  const stopRecordLoop = useCallback(() => {
    if (recRafRef.current !== null) {
      cancelAnimationFrame(recRafRef.current);
      recRafRef.current = null;
    }
    if (recCanvasStreamRef.current) {
      recCanvasStreamRef.current.getTracks().forEach((t) => t.stop());
      recCanvasStreamRef.current = null;
    }
  }, []);

  const stopStream = useCallback(() => {
    stopRecordLoop();
    if (recorderRef.current && recorderRef.current.state !== 'inactive') {
      try {
        recorderRef.current.onstop = null;
        recorderRef.current.stop();
      } catch {
        // ignore
      }
      recorderRef.current = null;
    }
    isRecordingRef.current = false;
    setIsRecording(false);
    if (streamRef.current) {
      streamRef.current.getTracks().forEach((t) => t.stop());
      streamRef.current = null;
    }
  }, [stopRecordLoop]);

  const pickMainCameraDeviceId = useCallback(
    async (targetFacing: 'user' | 'environment'): Promise<string | null> => {
      if (!navigator.mediaDevices?.enumerateDevices) return null;
      try {
        const devices = await navigator.mediaDevices.enumerateDevices();
        const videos = devices.filter((d) => d.kind === 'videoinput' && d.deviceId);
        if (videos.length <= 1) return videos[0]?.deviceId || null;

        const isSecondaryLens = (label: string) =>
          /tele|telephoto|macro|depth|bokeh|ultra\s*wide|0\.5x|0\.6x|\b[235]x\b|10x|mono|\bir\b/i.test(
            label
          );

        if (targetFacing === 'environment') {
          const backCams = videos.filter((d) => {
            const lbl = (d.label || '').toLowerCase();
            return (
              lbl.includes('back') ||
              lbl.includes('rear') ||
              lbl.includes('environment') ||
              (!lbl.includes('front') && !lbl.includes('user') && !lbl.includes('selfie'))
            );
          });
          const primaryBackCams = backCams.filter((d) => !isSecondaryLens(d.label || ''));
          const pool = primaryBackCams.length > 0 ? primaryBackCams : backCams;
          const exactMain = pool.find((d) => {
            const lbl = (d.label || '').toLowerCase();
            return (
              lbl.includes('camera2 0') ||
              lbl.includes('camera 0') ||
              lbl === 'back camera' ||
              lbl.includes('main') ||
              lbl.includes('1x')
            );
          });
          return exactMain?.deviceId || pool[0]?.deviceId || null;
        }

        const frontCams = videos.filter((d) => {
          const lbl = (d.label || '').toLowerCase();
          return lbl.includes('front') || lbl.includes('user') || lbl.includes('selfie');
        });
        const primaryFront = frontCams.filter((d) => !isSecondaryLens(d.label || ''));
        return primaryFront[0]?.deviceId || frontCams[0]?.deviceId || null;
      } catch {
        return null;
      }
    },
    []
  );

  const startCamera = useCallback(async () => {
    stopStream();
    setCameraError(null);

    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      setCameraError('Camera API is unavailable on this browser or insecure connection.');
      return;
    }

    const win = window as Window & { __ludostarPickingMedia?: boolean };
    win.__ludostarPickingMedia = true;
    zoomRef.current = 1.0;
    setZoom(1.0);

    const openWithConstraints = async (deviceId: string | null): Promise<MediaStream> => {
      const baseVideo: MediaTrackConstraints = deviceId
        ? { deviceId: { exact: deviceId } }
        : { facingMode };

      const attempts: MediaStreamConstraints[] = [
        {
          video: {
            ...baseVideo,
            width: { ideal: 1440 },
            height: { ideal: 1920 },
          },
          audio: true,
        },
        {
          video: {
            ...baseVideo,
            width: { ideal: 1080 },
            height: { ideal: 1920 },
          },
          audio: true,
        },
        {
          video: {
            ...baseVideo,
            width: { ideal: 1080 },
            height: { ideal: 1440 },
          },
          audio: true,
        },
        {
          video: {
            ...baseVideo,
            width: { ideal: 1280 },
            height: { ideal: 960 },
          },
          audio: true,
        },
        { video: baseVideo, audio: true },
        { video: baseVideo, audio: false },
      ];

      let lastErr: unknown;
      for (const constraints of attempts) {
        try {
          return await navigator.mediaDevices.getUserMedia(constraints);
        } catch (err) {
          lastErr = err;
        }
      }
      throw lastErr;
    };

    try {
      let stream = await openWithConstraints(null);
      let vTrack = stream.getVideoTracks()[0];

      // Ensure multi-camera phones pick the true 1x Main lens rather than telephoto/macro/ultrawide
      const mainDeviceId = await pickMainCameraDeviceId(facingMode);
      const currentDeviceId = vTrack?.getSettings?.().deviceId;
      if (mainDeviceId && currentDeviceId && mainDeviceId !== currentDeviceId) {
        try {
          const betterStream = await openWithConstraints(mainDeviceId);
          stream.getTracks().forEach((t) => t.stop());
          stream = betterStream;
          vTrack = stream.getVideoTracks()[0];
        } catch {
          // keep initial stream if explicit device switch fails
        }
      }

      if (vTrack && typeof vTrack.applyConstraints === 'function') {
        const caps = vTrack.getCapabilities?.() as
          | (MediaTrackCapabilities & { zoom?: { min: number; max: number } })
          | undefined;
        // Explicitly lock optical/hardware zoom to 1.0x so camera opens unzoomed and digital slide-to-zoom is accurate
        if (caps?.zoom && caps.zoom.max >= caps.zoom.min) {
          const oneX = Math.max(caps.zoom.min, Math.min(caps.zoom.max, 1.0));
          await vTrack
            .applyConstraints({
              advanced: [{ zoom: oneX } as MediaTrackConstraintSet],
            })
            .catch(() => {});
        }
      }

      streamRef.current = stream;
      if (videoRef.current) {
        videoRef.current.srcObject = stream;
        await videoRef.current.play().catch(() => {});
      }
    } catch {
      setCameraError('Camera permission denied or unavailable on this device.');
    } finally {
      window.setTimeout(() => {
        win.__ludostarPickingMedia = false;
      }, 600);
    }
  }, [facingMode, pickMainCameraDeviceId, stopStream]);

  useEffect(() => {
    if (!captured) {
      void startCamera();
    }
    return () => {
      stopStream();
    };
  }, [captured, startCamera, stopStream]);

  // Apply rear torch flash if supported when flashOn toggles
  useEffect(() => {
    if (!streamRef.current || facingMode !== 'environment') return;
    const vTrack = streamRef.current.getVideoTracks()[0];
    if (!vTrack || typeof vTrack.applyConstraints !== 'function') return;
    vTrack
      .applyConstraints({
        advanced: [{ torch: flashOn } as MediaTrackConstraintSet],
      })
      .catch(() => {});
  }, [flashOn, facingMode]);

  // Revoke object URL when preview changes or unmounts
  useEffect(() => {
    const url = captured?.previewUrl;
    return () => {
      if (url && url.startsWith('blob:')) {
        URL.revokeObjectURL(url);
      }
    };
  }, [captured]);

  const applyZoom = useCallback((nextZoom: number) => {
    const clamped = Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, Number(nextZoom.toFixed(2))));
    zoomRef.current = clamped;
    setZoom(clamped);
  }, []);

  // Center-crop, mirror (front camera) & zoom the live video onto a canvas with target portrait/landscape dimensions
  const renderCoverFrame = useCallback(
    (
      video: HTMLVideoElement,
      canvas: HTMLCanvasElement,
      targetW: number,
      targetH: number,
      applyCssZoom: boolean
    ) => {
      const vw = video.videoWidth;
      const vh = video.videoHeight;
      if (vw === 0 || vh === 0) return false;

      if (canvas.width !== targetW || canvas.height !== targetH) {
        canvas.width = targetW;
        canvas.height = targetH;
      }

      const ctx = canvas.getContext('2d');
      if (!ctx) return false;

      const targetAspect = targetW / targetH;
      const videoAspect = vw / vh;

      let sx = 0;
      let sy = 0;
      let sw = vw;
      let sh = vh;

      if (videoAspect > targetAspect) {
        sw = vh * targetAspect;
        sx = (vw - sw) / 2;
      } else {
        sh = vw / targetAspect;
        sy = (vh - sh) / 2;
      }

      const z = applyCssZoom ? zoomRef.current : 1;
      if (z > 1) {
        const zw = sw / z;
        const zh = sh / z;
        sx += (sw - zw) / 2;
        sy += (sh - zh) / 2;
        sw = zw;
        sh = zh;
      }

      ctx.save();
      ctx.fillStyle = '#09090b';
      ctx.fillRect(0, 0, targetW, targetH);
      if (facingMode === 'user') {
        ctx.translate(targetW, 0);
        ctx.scale(-1, 1);
      }
      ctx.drawImage(video, sx, sy, sw, sh, 0, 0, targetW, targetH);
      ctx.restore();
      return true;
    },
    [facingMode]
  );

  // Render zoomed & mirrored portrait photo frame onto canvas at full uncropped phone resolution
  const drawFrameToCanvas = useCallback(() => {
    const video = videoRef.current;
    const canvas = canvasRef.current;
    if (!video || !canvas || video.videoWidth === 0 || video.videoHeight === 0) return false;

    const { width, height } = getPortraitTargetSize(
      video.videoWidth,
      video.videoHeight,
      1920,
      2560
    );
    return renderCoverFrame(video, canvas, width, height, true);
  }, [renderCoverFrame]);

  const takePhoto = useCallback(() => {
    const drew = drawFrameToCanvas();
    const canvas = canvasRef.current;
    if (!drew || !canvas) {
      setCameraError('Camera is still loading, please try again.');
      return;
    }
    canvas.toBlob(
      (blob) => {
        if (!blob) return;
        const previewUrl = URL.createObjectURL(blob);
        setSendError(null);
        setVideoPreviewFailed(false);
        setCaptured({
          kind: 'photo',
          previewUrl,
          blob,
          mimeType: 'image/jpeg',
        });
      },
      'image/jpeg',
      0.92
    );
  }, [drawFrameToCanvas]);

  const stopVideoRecording = useCallback(() => {
    isRecordingRef.current = false;
    setIsRecording(false);
    const rec = recorderRef.current;
    if (rec && rec.state !== 'inactive') {
      try {
        rec.stop();
      } catch {
        // ignore stop error
      }
    }
  }, []);

  // Recording timer
  useEffect(() => {
    if (!isRecording) return;
    const id = window.setInterval(() => {
      const elapsed = Math.floor((Date.now() - recordStartRef.current) / 1000);
      setRecordSeconds(elapsed);
      if (elapsed >= MAX_VIDEO_SECONDS) {
        stopVideoRecording();
      }
    }, 200);
    return () => window.clearInterval(id);
  }, [isRecording, stopVideoRecording]);

  const startVideoRecording = useCallback(() => {
    const stream = streamRef.current;
    const video = videoRef.current;
    if (!stream || isRecordingRef.current) return;

    if (typeof MediaRecorder === 'undefined') {
      setCameraError('Video recording is not supported on this browser.');
      return;
    }

    stopRecordLoop();

    // Record matching the phone's full uncropped portrait aspect ratio at Full HD (up to 1080p)
    // so video has zero crop/zoom by default and smooth slide-to-zoom + front mirroring are baked in.
    let recordingStream: MediaStream = stream;

    if (video && video.videoWidth > 0 && video.videoHeight > 0) {
      if (!recCanvasRef.current) {
        recCanvasRef.current = document.createElement('canvas');
      }
      const recCanvas = recCanvasRef.current;
      const { width: recW, height: recH } = getPortraitTargetSize(
        video.videoWidth,
        video.videoHeight,
        1080,
        1920
      );
      renderCoverFrame(video, recCanvas, recW, recH, true);

      if (typeof recCanvas.captureStream === 'function') {
        const canvasStream = recCanvas.captureStream(30);
        if (canvasStream.getVideoTracks().length > 0) {
          recCanvasStreamRef.current = canvasStream;
          const combinedTracks = [
            ...canvasStream.getVideoTracks(),
            ...stream.getAudioTracks(),
          ];
          recordingStream = new MediaStream(combinedTracks);

          let lastDraw = 0;
          const drawLoop = (now: number) => {
            if (!isRecordingRef.current) return;
            if (now - lastDraw >= 32) {
              lastDraw = now;
              const liveVideo = videoRef.current;
              const liveCanvas = recCanvasRef.current;
              if (liveVideo && liveCanvas) {
                renderCoverFrame(liveVideo, liveCanvas, recW, recH, true);
              }
            }
            recRafRef.current = requestAnimationFrame(drawLoop);
          };
          recRafRef.current = requestAnimationFrame(drawLoop);
        }
      }
    }

    // Record for universal playback across Web, Android APK WebView, and iOS Safari
    const apple = isAppleMobileDevice();
    const preferredTypes = apple
      ? [
          'video/mp4;codecs=avc1.42E01E,mp4a.40.2',
          'video/mp4;codecs=h264,aac',
          'video/mp4',
          'video/webm;codecs=vp8,opus',
          'video/webm',
        ]
      : [
          'video/mp4;codecs=avc1.42E01E,mp4a.40.2',
          'video/mp4;codecs=h264,aac',
          'video/webm;codecs=vp8,opus',
          'video/webm',
          'video/mp4',
          'video/webm;codecs=vp9,opus',
        ];

    const supportedMime =
      preferredTypes.find(
        (t) => typeof MediaRecorder.isTypeSupported === 'function' && MediaRecorder.isTypeSupported(t)
      ) || '';

    chunksRef.current = [];
    let recorder: MediaRecorder;
    try {
      recorder = new MediaRecorder(recordingStream, {
        ...(supportedMime ? { mimeType: supportedMime } : {}),
        videoBitsPerSecond: 2_500_000,
        audioBitsPerSecond: 96_000,
      });
    } catch {
      try {
        recorder = supportedMime
          ? new MediaRecorder(recordingStream, { mimeType: supportedMime })
          : new MediaRecorder(recordingStream);
      } catch {
        try {
          recorder = new MediaRecorder(recordingStream);
        } catch {
          stopRecordLoop();
          try {
            recorder = new MediaRecorder(stream);
          } catch {
            setCameraError('Could not start video recorder on this device.');
            return;
          }
        }
      }
    }

    recorder.ondataavailable = (ev) => {
      if (ev.data && ev.data.size > 0) {
        chunksRef.current.push(ev.data);
      }
    };

    recorder.onerror = () => {
      stopRecordLoop();
      isRecordingRef.current = false;
      setIsRecording(false);
      setCameraError('Video recording error occurred. Please try again.');
    };

    recorder.onstop = () => {
      stopRecordLoop();
      const fallbackMime = apple ? 'video/mp4' : 'video/webm';
      const rawMime = recorder.mimeType || supportedMime || fallbackMime;
      const cleanMime = rawMime.split(';')[0].trim() || fallbackMime;
      const blob = new Blob(chunksRef.current, { type: cleanMime });
      if (blob.size === 0) {
        setCameraError('Video capture was empty. Please record a little longer.');
        return;
      }

      const previewUrl = URL.createObjectURL(blob);
      const duration = Math.max(1, Math.round((Date.now() - recordStartRef.current) / 1000));
      setSendError(null);
      setVideoPreviewFailed(false);
      setPreviewMuted(true);
      setCaptured({
        kind: 'video',
        previewUrl,
        blob,
        mimeType: cleanMime,
        durationSec: duration,
      });
    };

    recorderRef.current = recorder;
    recordStartRef.current = Date.now();
    setRecordSeconds(0);
    setCameraError(null);
    isRecordingRef.current = true;
    setIsRecording(true);

    try {
      recorder.start(500);
    } catch {
      try {
        recorder.start();
      } catch {
        stopRecordLoop();
        isRecordingRef.current = false;
        setIsRecording(false);
        setCameraError('Could not start recording. Please use Gallery upload.');
      }
    }
  }, [renderCoverFrame, stopRecordLoop]);

  const videoHoldStartedAtRef = useRef<number>(0);
  const videoWasAlreadyRecordingRef = useRef(false);
  const slidWhileHoldingRef = useRef(false);

  const handleShutterPointerDown = (e: React.PointerEvent<HTMLButtonElement>) => {
    e.preventDefault();

    try {
      (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
    } catch {
      // ignore if capture unsupported
    }

    isHoldingRef.current = true;
    slidWhileHoldingRef.current = false;
    pointerStartRef.current = {
      x: e.clientX,
      y: e.clientY,
      baseZoom: zoomRef.current,
    };

    if (captureMode === 'video') {
      if (isRecordingRef.current) {
        videoWasAlreadyRecordingRef.current = true;
      } else {
        videoWasAlreadyRecordingRef.current = false;
        videoHoldStartedAtRef.current = Date.now();
        startVideoRecording();
      }
      return;
    }

    if (isRecordingRef.current) {
      stopVideoRecording();
      return;
    }

    holdTimerRef.current = window.setTimeout(() => {
      if (isHoldingRef.current) {
        startVideoRecording();
      }
    }, 220);
  };

  const handleShutterPointerMove = (e: React.PointerEvent<HTMLButtonElement>) => {
    if (!isHoldingRef.current || !pointerStartRef.current) return;
    const dx = e.clientX - pointerStartRef.current.x;
    const dy = e.clientY - pointerStartRef.current.y;

    if (Math.hypot(dx, dy) > 10) {
      slidWhileHoldingRef.current = true;
    }

    // Slide up to zoom in, slide down to zoom out (1.0x -> 4.0x)
    // Also supports sliding sideways when moving predominantly horizontally
    if (Math.abs(dy) >= Math.abs(dx) * 0.65) {
      const deltaZoom = -dy / 85;
      applyZoom(pointerStartRef.current.baseZoom + deltaZoom);
    } else if (Math.abs(dx) > 10) {
      const deltaZoom = dx / 95;
      applyZoom(pointerStartRef.current.baseZoom + deltaZoom);
    }
  };

  const handleShutterPointerUp = () => {
    if (!isHoldingRef.current) return;
    isHoldingRef.current = false;
    pointerStartRef.current = null;

    if (holdTimerRef.current !== null) {
      clearTimeout(holdTimerRef.current);
      holdTimerRef.current = null;
    }

    if (captureMode === 'video') {
      if (videoWasAlreadyRecordingRef.current) {
        if (!slidWhileHoldingRef.current) {
          stopVideoRecording();
        }
        return;
      }
      const heldDuration = Date.now() - videoHoldStartedAtRef.current;
      // If user held > 320ms or slid to zoom while holding, releasing finishes the recording.
      // Quick tap (< 320ms without sliding) keeps hands-free recording active until tapped again.
      if ((heldDuration > 320 || slidWhileHoldingRef.current) && isRecordingRef.current) {
        stopVideoRecording();
      }
      return;
    }

    if (isRecordingRef.current) {
      stopVideoRecording();
    } else {
      takePhoto();
    }
  };

  const handleSend = async () => {
    if (!captured || sending) return;
    setSending(true);
    setSendError(null);
    try {
      await onSendMedia({
        kind: captured.kind,
        blob: captured.blob,
        mimeType: captured.mimeType,
        caption: caption.trim(),
        vanish: vanishSnap,
        durationSec: captured.durationSec,
      });
      onClose();
    } catch (err) {
      setSendError(err instanceof Error ? err.message : 'Failed to send snap. Try again.');
    } finally {
      setSending(false);
    }
  };

  const progressRatio = Math.min(1, recordSeconds / MAX_VIDEO_SECONDS);

  return (
    <div className="fixed inset-0 h-[100dvh] z-50 bg-black flex flex-col select-none overflow-hidden">
      {/* Offscreen active canvas for still photos */}
      <canvas
        ref={canvasRef}
        className="fixed -left-[9999px] top-0 w-[1px] h-[1px] opacity-0 pointer-events-none"
      />

      {!captured ? (
        <div className="relative flex-1 min-h-0 overflow-hidden bg-zinc-950 flex items-center justify-center">
          {cameraError ? (
            <div className="p-6 text-center max-w-xs space-y-3">
              <Camera className="w-12 h-12 text-slate-400 mx-auto" />
              <p className="text-sm text-slate-300">{cameraError}</p>
              <button
                onClick={() => void startCamera()}
                className="px-4 py-2 rounded-xl bg-amber-400 text-black font-bold text-xs"
              >
                Retry Camera
              </button>
            </div>
          ) : (
            <div className="relative w-full h-full overflow-hidden flex items-center justify-center bg-black">
              <video
                ref={videoRef}
                playsInline
                muted
                autoPlay
                style={{
                  transform:
                    facingMode === 'user'
                      ? `scaleX(-1)${zoom > 1 ? ` scale(${zoom})` : ''}`
                      : zoom > 1
                      ? `scale(${zoom})`
                      : undefined,
                }}
                className="w-full h-full object-contain transition-transform duration-75"
              />
            </div>
          )}

          {/* Top Camera Controls */}
          <div className="absolute top-[max(0.85rem,env(safe-area-inset-top))] inset-x-4 flex items-center justify-between z-20">
            <button
              onClick={onClose}
              aria-label="Close Camera"
              className="w-10 h-10 rounded-full bg-black/55 backdrop-blur-md text-white flex items-center justify-center"
            >
              <X className="w-5 h-5" />
            </button>

            {isRecording && (
              <button
                type="button"
                onClick={stopVideoRecording}
                className="px-3 py-1.5 rounded-full bg-rose-600 text-white font-mono-num text-xs font-bold flex items-center gap-2 shadow-lg"
              >
                <span className="w-2 h-2 rounded-full bg-white animate-pulse" />
                <span>00:{String(recordSeconds).padStart(2, '0')} · Tap Stop</span>
              </button>
            )}

            <div className="flex items-center gap-2">
              <button
                onClick={() => setFlashOn((f) => !f)}
                aria-label="Toggle Flash"
                className="w-10 h-10 rounded-full bg-black/55 backdrop-blur-md text-white flex items-center justify-center"
              >
                {flashOn ? (
                  <Zap className="w-5 h-5 text-amber-300" />
                ) : (
                  <ZapOff className="w-5 h-5" />
                )}
              </button>
              <button
                onClick={() =>
                  setFacingMode((m) => (m === 'user' ? 'environment' : 'user'))
                }
                aria-label="Flip Camera"
                className="w-10 h-10 rounded-full bg-black/55 backdrop-blur-md text-white flex items-center justify-center"
              >
                <RefreshCw className="w-5 h-5" />
              </button>
            </div>
          </div>

          {/* Live Zoom & Mode Switcher */}
          <div className="absolute bottom-[max(7.25rem,calc(6.5rem+env(safe-area-inset-bottom)))] left-1/2 -translate-x-1/2 z-20 flex flex-col items-center gap-1.5 w-full px-4">
            <div className="flex items-center gap-2">
              <div className="px-3 py-1 rounded-full bg-black/65 backdrop-blur-md border border-white/15 font-mono-num text-xs font-bold text-amber-300 flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => applyZoom(zoom - 0.25)}
                  className="px-1 text-white/80 hover:text-white"
                >
                  -
                </button>
                <span>{zoom.toFixed(1)}x</span>
                <button
                  type="button"
                  onClick={() => applyZoom(zoom + 0.25)}
                  className="px-1 text-white/80 hover:text-white"
                >
                  +
                </button>
              </div>

              {!isRecording && (
                <div className="p-0.5 rounded-full bg-black/65 backdrop-blur-md border border-white/15 flex items-center text-[11px] font-bold">
                  <button
                    type="button"
                    onClick={() => setCaptureMode('photo')}
                    className={`px-2.5 py-1 rounded-full transition ${
                      captureMode === 'photo'
                        ? 'bg-white text-black'
                        : 'text-white/75 hover:text-white'
                    }`}
                  >
                    Photo
                  </button>
                  <button
                    type="button"
                    onClick={() => setCaptureMode('video')}
                    className={`px-2.5 py-1 rounded-full transition flex items-center gap-1 ${
                      captureMode === 'video'
                        ? 'bg-rose-500 text-white'
                        : 'text-white/75 hover:text-white'
                    }`}
                  >
                    <Video className="w-3 h-3" />
                    Video
                  </button>
                </div>
              )}
            </div>

            <span className="text-[11px] text-white/85 bg-black/55 px-2.5 py-0.5 rounded-full text-center">
              {isRecording
                ? 'Hold & slide up/down to zoom · Release or tap Stop'
                : captureMode === 'video'
                ? 'Hold & slide to zoom · or tap to start/stop'
                : 'Tap for photo · Hold & slide to zoom video'}
            </span>
          </div>

          {/* Bottom Shutter Bar */}
          <div className="absolute bottom-[max(1rem,env(safe-area-inset-bottom))] inset-x-0 flex items-center justify-center z-20">
            <button
              type="button"
              onPointerDown={handleShutterPointerDown}
              onPointerMove={handleShutterPointerMove}
              onPointerUp={handleShutterPointerUp}
              onPointerCancel={handleShutterPointerUp}
              onContextMenu={(e) => e.preventDefault()}
              aria-label={captureMode === 'video' ? 'Start or stop video' : 'Capture photo or hold for video'}
              className="relative w-20 h-20 flex items-center justify-center touch-none cursor-pointer"
            >
              <svg viewBox="0 0 88 88" className="absolute inset-0 w-full h-full -rotate-90">
                <circle
                  cx="44"
                  cy="44"
                  r="39"
                  fill="none"
                  stroke={captureMode === 'video' && !isRecording ? 'rgba(244,63,94,0.9)' : 'rgba(255,255,255,0.88)'}
                  strokeWidth="5"
                />
                {isRecording && (
                  <circle
                    cx="44"
                    cy="44"
                    r="39"
                    fill="none"
                    stroke="#ef4444"
                    strokeWidth="6"
                    strokeLinecap="round"
                    strokeDasharray={2 * Math.PI * 39}
                    strokeDashoffset={2 * Math.PI * 39 * (1 - progressRatio)}
                  />
                )}
              </svg>
              <span
                className={`rounded-full transition-all duration-150 flex items-center justify-center ${
                  isRecording
                    ? 'w-8 h-8 rounded-lg bg-rose-500 scale-95'
                    : captureMode === 'video'
                    ? 'w-14 h-14 bg-rose-500'
                    : 'w-14 h-14 bg-white/95'
                }`}
              >
                {isRecording && <Square className="w-3.5 h-3.5 text-white fill-white" />}
              </span>
            </button>
          </div>
        </div>
      ) : (
        /* Captured Snap Preview Screen */
        <div className="relative flex-1 min-h-0 overflow-hidden bg-black flex flex-col">
          <div className="relative flex-1 min-h-0 overflow-hidden flex items-center justify-center bg-black">
            {captured.kind === 'photo' ? (
              <img
                src={captured.previewUrl}
                alt="Captured snap"
                className="max-w-full max-h-full w-full h-full object-contain"
              />
            ) : videoPreviewFailed ? (
              <div className="p-6 text-center space-y-2 text-white/80">
                <Video className="w-12 h-12 mx-auto text-amber-300" />
                <p className="text-sm font-semibold">
                  Video ready ({captured.durationSec || 1}s · {(captured.blob.size / (1024 * 1024)).toFixed(1)} MB)
                </p>
                <p className="text-xs text-white/55">Tap Send below to deliver it in chat.</p>
              </div>
            ) : (
              <video
                key={captured.previewUrl}
                src={captured.previewUrl}
                autoPlay
                loop
                muted={previewMuted}
                playsInline
                controls
                onError={() => setVideoPreviewFailed(true)}
                className="max-w-full max-h-full w-full h-full object-contain"
              />
            )}

            <button
              onClick={() => {
                setCaptured(null);
                setCaption('');
                setSendError(null);
                setVideoPreviewFailed(false);
                applyZoom(1.0);
              }}
              aria-label="Discard"
              className="absolute top-[max(0.85rem,env(safe-area-inset-top))] left-4 w-10 h-10 rounded-full bg-black/65 text-white flex items-center justify-center z-10"
            >
              <Trash2 className="w-5 h-5" />
            </button>

            <div className="absolute top-[max(0.85rem,env(safe-area-inset-top))] right-4 flex items-center gap-2 z-10">
              {captured.kind === 'video' && (
                <button
                  onClick={() => setPreviewMuted((m) => !m)}
                  aria-label={previewMuted ? 'Unmute video' : 'Mute video'}
                  className="w-10 h-10 rounded-full bg-black/65 border border-white/20 text-white flex items-center justify-center"
                >
                  {previewMuted ? <VolumeX className="w-4 h-4" /> : <Volume2 className="w-4 h-4" />}
                </button>
              )}
              <button
                onClick={() => setVanishSnap((v) => !v)}
                className={`px-3.5 h-10 rounded-full text-xs font-bold flex items-center gap-1.5 backdrop-blur-md border transition ${
                  vanishSnap
                    ? 'bg-violet-600/90 border-violet-300 text-white'
                    : 'bg-black/65 border-white/25 text-white/80'
                }`}
              >
                <EyeOff className="w-4 h-4" />
                <span>{vanishSnap ? 'Vanish ON' : 'Keep'}</span>
              </button>
            </div>

            {sendError && (
              <div className="absolute bottom-3 inset-x-4 px-3 py-2 rounded-xl bg-rose-600/95 text-white text-xs text-center font-medium shadow-lg z-20">
                {sendError}
              </div>
            )}
          </div>

          <div className="shrink-0 p-3 pb-[max(0.85rem,env(safe-area-inset-bottom))] bg-zinc-950 border-t border-white/10 flex items-center gap-2 z-20">
            <input
              value={caption}
              onChange={(e) => setCaption(e.target.value)}
              maxLength={140}
              placeholder="Add a caption..."
              className="flex-1 min-w-0 h-11 px-3.5 rounded-2xl bg-white/10 border border-white/15 text-sm text-white placeholder:text-white/45 focus:outline-none focus:border-amber-400"
            />
            <button
              disabled={sending}
              onClick={() => void handleSend()}
              className="h-11 px-4 rounded-2xl bg-amber-400 hover:bg-amber-300 text-black font-display font-bold text-sm flex items-center gap-1.5 disabled:opacity-50 shrink-0"
            >
              <span>{sending ? 'Sending...' : 'Send'}</span>
              <Send className="w-4 h-4" />
            </button>
          </div>
        </div>
      )}
    </div>
  );
};
