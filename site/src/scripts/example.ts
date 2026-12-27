import { sculpture } from './machine';
import { lines } from './lines';
import { announce } from './page';

const machine = document.querySelector<HTMLCanvasElement>('#machine')!;
const controls = document.querySelector<HTMLElement>('.transport')!;
const toggle = controls.querySelector<HTMLButtonElement>('#toggle')!;
const dialogue = document.querySelector<HTMLElement>('.dialogue')!;
const speaker = dialogue.querySelector('.speaker')!;
const line = dialogue.querySelector('#line')!;
const bars = document.querySelectorAll<HTMLElement>('.bars i');
const reduced = matchMedia('(prefers-reduced-motion: reduce)');
const draw = machine.getContext('2d') && sculpture(machine);
const dust = document.querySelector<HTMLCanvasElement>('#dust')!.getContext('2d');
if (dust) {
    const field = dust.createImageData(1440, 900);
    for (let i = 0; i < field.data.length; i += 4) {
        field.data[i] = field.data[i + 1] = field.data[i + 2] = 255;
        field.data[i + 3] = Math.random() * 255;
    }
    dust.putImageData(field, 0, 0);
}

// One clock drives the dialogue, hinge motion and lamps.
let frame = 0,
    stamp = 0,
    index = 0,
    elapsed = 0,
    pointer = 0,
    lean = 0;
let paused = reduced.matches;
let visible = false;

function change(delta: number) {
    index = (index + lines.length + delta) % lines.length;
    elapsed = 0;
    const [who, what, , note] = lines[index];
    speaker.textContent = who;
    if (note) {
        const small = document.createElement('small');
        small.textContent = ` (${note})`;
        speaker.append(small);
    }
    line.textContent = what;
    if (who === 'Saved') {
        const undo = document.createElement('button');
        undo.className = 'undo';
        undo.textContent = 'Undo';
        undo.onfocus = () => {
            paused = true;
            animate();
        };
        undo.onclick = () => {
            speaker.textContent = 'Undone';
            undo.remove();
            announce('Undone in this example.');
            toggle.focus();
        };
        line.append(undo);
    }
}

function ease(value: number) {
    const v = Math.min(1, Math.max(0, value));
    return v * v * (3 - 2 * v);
}

function paint(dt: number) {
    if (!draw) return;
    const [who, , duration] = lines[index];
    const t = elapsed / 1000;
    const still = reduced.matches;
    let open = 1;
    if (!still) {
        if (!index) open = ease((elapsed - 240) / 1600);
        if (index === lines.length - 1) open = ease((duration - elapsed - 640) / 1600);
        if (index === 7) open = 1 - 0.34 * Math.sin((elapsed / duration) * Math.PI) ** 2;
        const target = (pointer * 0.034 + 0.023 * Math.sin(1.04 * t + index * 2)) * open;
        lean += (target - lean) * Math.min(1, dt / 560);
    }
    const signal = who === 'TARS' && open > 0.4;
    draw(open, still ? 0 : lean, (i) => {
        if (!signal) return 0;
        if (still) return i === 0 ? 0.8 : 0.1;
        return 0.12 + 0.88 * (0.5 + 0.5 * Math.sin(t * 8 - i * 1.8)) ** 2;
    });
    bars.forEach((bar, i) => {
        const level = signal ? 0.3 + 0.7 * Math.sin(t * 5 + i * 1.9) ** 2 : 0.3;
        bar.style.transform = `scaleY(${still ? 1 : level})`;
    });
}

function tick(now: number) {
    if (now - stamp >= 1000 / 30 - 1) {
        const dt = Math.min(now - stamp, 80);
        stamp = now;
        elapsed += dt;
        if (elapsed >= lines[index][2]) change(1);
        paint(dt);
    }
    frame = requestAnimationFrame(tick);
}

function animate() {
    cancelAnimationFrame(frame);
    dialogue.ariaLive = paused ? 'polite' : 'off';
    toggle.ariaLabel = paused ? 'Play example' : 'Pause example';
    toggle
        .querySelector('path')!
        .setAttribute('d', paused ? 'M6 4 19 12 6 20Z' : 'M7 5h2v14H7zM15 5h2v14h-2z');
    if (document.hidden || !visible) return;
    stamp = performance.now();
    paint(0);
    if (!paused) frame = requestAnimationFrame(tick);
}

controls.querySelectorAll('button').forEach((button, i) => {
    button.onclick = () => {
        if (i === 1) paused = !paused;
        else {
            paused = true;
            change(i - 1);
            elapsed = 1900;
        }
        animate();
    };
});
reduced.onchange = () => {
    paused = reduced.matches;
    animate();
};
addEventListener('pointermove', (e) => (pointer = (e.clientX / innerWidth) * 2 - 1), {
    passive: true
});
document.addEventListener('pointerleave', () => (pointer = 0));
document.addEventListener('visibilitychange', animate);
addEventListener('resize', animate);
controls.hidden = false;
if (draw) {
    machine.hidden = false;
    paint(0);
    document.querySelector<HTMLImageElement>('.stage img')!.hidden = true;
}
new IntersectionObserver(([entry]) => {
    visible = entry.isIntersecting;
    animate();
}).observe(document.querySelector('.stage')!);
