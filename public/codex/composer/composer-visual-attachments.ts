import { $, t, toast } from '../core/runtime.ts';

function pngFile(canvas: HTMLCanvasElement, name: string): Promise<File> {
  return new Promise((resolve, reject) => canvas.toBlob(blob => {
    if (blob) resolve(new File([blob], name, { type: 'image/png' }));
    else reject(new Error('Could not create an image'));
  }, 'image/png'));
}

export function mountSketch(attach: (file: File) => void) {
  const dialog = document.querySelector<HTMLDialogElement>('#composerSketchDialog')!;
  const canvas = document.querySelector<HTMLCanvasElement>('#composerSketchCanvas')!;
  const context = canvas.getContext('2d')!;
  const submit = document.querySelector<HTMLButtonElement>('#composerSketchAttach')!;
  let pointer: number | undefined;
  function clear() {
    context.fillStyle = 'white';
    context.fillRect(0, 0, canvas.width, canvas.height);
    submit.disabled = true;
    pointer = undefined;
  }
  function point(event: PointerEvent) {
    const bounds = canvas.getBoundingClientRect();
    return [(event.clientX - bounds.left) * canvas.width / bounds.width,
      (event.clientY - bounds.top) * canvas.height / bounds.height] as const;
  }
  canvas.onpointerdown = (event) => {
    if (pointer !== undefined || event.button !== 0) return;
    pointer = event.pointerId;
    canvas.setPointerCapture(pointer);
    const [x, y] = point(event);
    context.fillStyle = '#202124';
    context.beginPath();
    context.arc(x, y, 2, 0, 2 * Math.PI);
    context.fill();
    context.beginPath();
    context.moveTo(x, y);
    submit.disabled = false;
  };
  canvas.onpointermove = (event) => {
    if (event.pointerId !== pointer) return;
    context.lineTo(...point(event));
    context.strokeStyle = '#202124';
    context.lineCap = 'round';
    context.lineJoin = 'round';
    context.lineWidth = 4;
    context.stroke();
  };
  canvas.onlostpointercapture = () => { pointer = undefined; };
  $('#composerSketchClear').onclick = clear;
  $('#composerSketchCancel').onclick = () => dialog.close();
  submit.onclick = async () => {
    submit.disabled = true;
    try {
      const image = await pngFile(canvas, 'sketch.png');
      if (!dialog.open) return;
      attach(image);
      dialog.close();
    } catch {
      toast(t('Could not create an image'));
      submit.disabled = false;
    }
  };
  return () => {
    clear();
    dialog.showModal();
  };
}

export async function captureBrowserTab() {
  const stream = await navigator.mediaDevices.getDisplayMedia({ video: { displaySurface: 'browser' }, audio: false });
  const video = document.createElement('video');
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    const surface = stream.getVideoTracks()[0]?.getSettings().displaySurface;
    if (surface && surface !== 'browser') throw new Error('Choose a browser tab to attach');
    video.muted = true;
    video.srcObject = stream;
    await Promise.race([
      video.play(),
      new Promise<never>((_, reject) => {
        timeout = setTimeout(() => reject(new Error('Could not capture the browser tab')), 10_000);
      }),
    ]);
    if (!video.videoWidth || !video.videoHeight) throw new Error('Could not capture the browser tab');
    const scale = Math.min(1, 1920 / Math.max(video.videoWidth, video.videoHeight));
    const canvas = document.createElement('canvas');
    canvas.width = Math.round(video.videoWidth * scale);
    canvas.height = Math.round(video.videoHeight * scale);
    canvas.getContext('2d')!.drawImage(video, 0, 0, canvas.width, canvas.height);
    return await pngFile(canvas, 'browser-tab.png');
  } finally {
    clearTimeout(timeout);
    stream.getTracks().forEach(track => track.stop());
    video.srcObject = null;
  }
}
