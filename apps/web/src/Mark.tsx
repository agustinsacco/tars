import { useEffect, useRef } from 'react';
import logo from '../../../site/public/logo.png';
import type { Stage } from './voice';
const figure = new Image();
figure.src = logo;

export function Mark({
    stage,
    offline,
    label,
    tap,
    hold
}: {
    stage?: Stage;
    offline?: boolean;
    label: string;
    tap: () => void;
    hold?: () => void;
}) {
    const canvas = useRef<HTMLCanvasElement>(null);
    const pressing = useRef<number>(undefined),
        held = useRef(false);
    useEffect(() => () => clearTimeout(pressing.current), []);
    useEffect(() => draw(canvas.current!, stage, !!offline), [stage, offline]);
    return (
        <button
            type="button"
            className="orb"
            aria-label={label}
            onPointerDown={(e) => {
                if (hold && e.isPrimary && e.button === 0) {
                    held.current = false;
                    pressing.current = window.setTimeout(() => {
                        held.current = true;
                        hold();
                    }, 350);
                }
            }}
            onPointerUp={() => clearTimeout(pressing.current)}
            onPointerCancel={() => clearTimeout(pressing.current)}
            onClick={() => {
                if (!held.current) tap();
                held.current = false;
            }}
            onContextMenu={(e) => e.preventDefault()}
        >
            <canvas ref={canvas} />
        </button>
    );
}

/** Site mark rendered in the original 416-unit art space. A new stage clears all envelope history. */
function draw(c: HTMLCanvasElement, stage: Stage | undefined, offline: boolean) {
    const x = c.getContext('2d')!,
        reduced = matchMedia('(prefers-reduced-motion: reduce)').matches;
    let prev = -100,
        raf = 0,
        energy = 0,
        high = 0,
        low = 0;
    const v = stage?.phase,
        analyser = stage?.analyser;
    const out = v === 'speaking',
        listen = v === 'listening',
        muted = offline || v === 'muted' || v === 'error',
        q = !muted && (v === 'transcribing' || v === 'checking' || v === 'preparing'),
        live = (out || listen) && !muted;
    const clamp = (n: number) => Math.min(1, Math.max(0, n));
    const art = document.createElement('canvas');
    art.width = 416;
    art.height = 416;
    const paint = art.getContext('2d')!;
    const bins = new Uint8Array(512),
        buf = new Float32Array(1024),
        history = new Array(65).fill(0);
    function frame(t: number) {
        if (!c.isConnected) return;
        if (t - prev < (reduced ? 160 : 29)) {
            raf = requestAnimationFrame(frame);
            return;
        }

        prev = t;
        const w = c.clientWidth,
            h = c.clientHeight,
            d = Math.min(devicePixelRatio, 2);
        if (!w || !h) {
            raf = requestAnimationFrame(frame);
            return;
        }

        if (c.width !== Math.round(w * d) || c.height !== Math.round(h * d)) {
            c.width = Math.round(w * d);
            c.height = Math.round(h * d);
        }

        x.setTransform(d, 0, 0, d, 0, 0);
        x.clearRect(0, 0, w, h);
        x.translate(w / 2, h / 2);
        const f = reduced ? 0 : t / 1000;
        let amp = 0,
            bright = 0,
            bass = 0;
        if (live && analyser) {
            analyser.getFloatTimeDomainData(buf);
            let rms = 0;
            for (let z of buf) rms += z * z;
            amp = clamp(Math.sqrt(rms / buf.length) * 6.5);
            analyser.getByteFrequencyData(bins);
            const band = (a: number, b: number) => {
                const r = analyser.context.sampleRate / 1024;
                let i = Math.max(1, Math.floor(a / r)),
                    j = Math.min(512, Math.ceil(b / r)),
                    sum = 0;
                for (let k = i; k < j; k++) sum += bins[k];
                return clamp(sum / (j - i) / 170);
            };
            bass = band(90, 470);
            bright = band(800, 3900);
        }
        energy += (amp - energy) * (amp > energy ? 0.54 : 0.21);
        high += (bright - high) * 0.25;
        low += (bass - low) * 0.24;
        if (muted) energy = 0;
        let e = reduced ? 0 : energy;
        history.pop();
        history.unshift(energy);
        const size = Math.min(w * (v ? 0.56 : 0.6), h * (v ? 0.6 : 0.69), v ? 215 : 235);
        let glow = x.createRadialGradient(0, 0, 0, 0, 0, size * 0.85);
        glow.addColorStop(0, 'rgba(249,115,22,' + (muted ? 0.03 : 0.21 + 0.18 * e) + ')');
        glow.addColorStop(0.56, 'rgba(249,94,12,' + (muted ? 0.01 : 0.068 + 0.065 * e) + ')');
        glow.addColorStop(1, 'rgba(249,92,10,0)');
        x.fillStyle = glow;
        x.fillRect(-w / 2, -h / 2, w, h);
        const R = size * 0.56;
        x.lineWidth = 1;
        if (v) {
            for (let i = 0; i < 100; i++) {
                const a = (i * Math.PI) / 50;
                let p = R + 2;
                const wave = live
                    ? Math.max(0.02, history[(out ? i : 100 - i) % 31]) *
                      (0.43 + 0.6 * Math.sin(i * 23 + high * 2) ** 2)
                    : 0;
                const length = i % 5 === 0 ? 5 : 2,
                    accent = q ? Math.cos(3 * a - f * 5) > 0.7 : live && wave > 0.14;
                x.strokeStyle = accent
                    ? 'rgba(255,143,54,' + (0.25 + 0.56 * wave + (q ? 0.23 : 0)) + ')'
                    : 'rgba(255,255,255,.14)';
                x.beginPath();
                x.moveTo(Math.cos(a) * p, Math.sin(a) * p);
                p += length + (reduced ? 0 : wave * size * 0.072);
                x.lineTo(Math.cos(a) * p, Math.sin(a) * p);
                x.stroke();
            }
        }

        const base = R + (v ? 15 : 1),
            width = Math.min(w * 0.48 - base, 118);
        for (let side of [-1, 1]) {
            let l = Math.floor(width / 4);
            for (let i = 0; i < l; i++) {
                const j = out ? i : l - i - 1,
                    ratio = i / l,
                    volume = history[Math.floor(j * 0.95)] || 0,
                    a = live
                        ? volume * (0.41 + 0.59 * Math.abs(Math.sin(i * 5.3 + f * 1.3 + high * 2)))
                        : 0;
                let length = live
                    ? 2 + (reduced ? 0 : a) * 50 * (1 - ratio * 0.6)
                    : 2 +
                      (q ? Math.sin(i * 0.36 - f * 6) * 3 + 3 : i === 0 ? 7 : i % 5 === 0 ? 3 : 0);
                x.fillStyle = muted
                    ? '#555'
                    : live
                      ? 'rgba(255,' + (out ? '125' : '163') + ',52,' + (0.98 - ratio * 0.59) + ')'
                      : 'rgba(251,146,60,' + (0.73 - ratio * 0.53) + ')';
                x.fillRect(Math.floor(side * (base + i * 4)), -length / 2, live ? 2 : 1.4, length);
            }
        }

        if (v && !muted) {
            x.fillStyle = '#fb923c';
            x.fillRect(-19, h * 0.432, 38 * energy, 2);
            x.fillStyle = '#ffffff30';
            x.fillRect(-19, h * 0.432, 38, 1);
        }

        x.save();
        const sway = muted || reduced ? 0 : Math.sin(f * 1.35);
        x.translate(0, sway * 3.2 + (listen ? 3.5 : -3.5) * e);
        x.rotate(
            reduced
                ? 0
                : 0.017 * sway +
                      (out ? -0.051 : 0.067) * e +
                      0.02 * e * (high - low) +
                      (q ? 0.05 * Math.sin(f * 4) : 0)
        );
        x.scale((size / 416) * (1 + 0.035 * e), (size / 416) * (1 + 0.042 * e));
        x.translate(-208, -208);
        if (muted) x.globalAlpha = 0.58;
        if (figure.complete && figure.naturalWidth) {
            {
                const x = paint;
                x.clearRect(0, 0, 416, 416);
                const motion = e * (0.026 + 0.042 * high) * (out ? -1 : 1);
                function part(poly: number[][], px: number, py: number, angle: number) {
                    x.save();
                    x.translate(px, py);
                    x.rotate(angle);
                    x.translate(-px, -py);
                    x.beginPath();
                    poly.forEach(([a, b], i) => (i ? x.lineTo(a, b) : x.moveTo(a, b)));
                    x.closePath();
                    x.clip();
                    x.drawImage(figure, 0, 0, 416, 416);
                    x.restore();
                }

                part(
                    [
                        [0, 0],
                        [416, 0],
                        [416, 416],
                        [0, 416]
                    ],
                    0,
                    0,
                    0
                );
                if (Math.abs(motion) > 0.002) {
                    x.save();
                    x.beginPath();
                    x.moveTo(0, 0);
                    x.lineTo(210, 0);
                    x.lineTo(218, 65);
                    x.lineTo(178, 200);
                    x.lineTo(134, 209);
                    x.lineTo(92, 188);
                    x.lineTo(0, 180);
                    x.closePath();
                    x.clip();
                    x.clearRect(0, 0, 220, 210);
                    x.restore();
                    part(
                        [
                            [0, 0],
                            [212, 0],
                            [219, 65],
                            [179, 201],
                            [134, 210],
                            [91, 189],
                            [0, 181]
                        ],
                        139,
                        203,
                        motion
                    );
                }
            }
            x.drawImage(art, 0, 0);
            x.globalCompositeOperation = 'screen';
            x.globalAlpha = muted ? 0 : 0.42 + 0.58 * e;
            const spot = (a: number, b: number, r: number) => {
                let gl = x.createRadialGradient(a, b, 0, a, b, r);
                gl.addColorStop(0, '#ff9a40');
                gl.addColorStop(0.3, '#ff75069c');
                gl.addColorStop(1, '#ff670000');
                x.fillStyle = gl;
                x.fillRect(a - r, b - r, r * 2, r * 2);
            };

            spot(140, 205, 10 + e * 18);
            spot(286, 187, 10 + e * 15);
            spot(201, 141, 7 + e * 11);
        }
        x.restore();
        raf = requestAnimationFrame(frame);
    }

    raf = requestAnimationFrame(frame);
    return () => cancelAnimationFrame(raf);
}
