type Stops = [offset: number, color: string][];

const metalStops = {
    pivot: [
        [0, '#949ba3'],
        [0.24, '#202329'],
        [0.73, '#0d1015'],
        [1, '#737c88']
    ],
    side: [
        [0, '#edf1f3'],
        [0.22, '#a8afb8'],
        [0.55, '#757d87'],
        [0.76, '#a2a9b2'],
        [1, '#4f555d']
    ],
    sideBevel: [
        [0, '#fdfdff'],
        [0.024, '#d9e1ea44'],
        [0.15, '#a0b3c400'],
        [0.95, '#0002'],
        [0.99, '#fff6'],
        [1, '#ffff']
    ],
    sideShade: [
        [0, '#02050c44'],
        [0.36, '#070c14a6'],
        [0.5, '#03050bea'],
        [0.75, '#05081488'],
        [1, '#080d1644']
    ],
    slotBevel: [
        [0, '#080c1366'],
        [0.18, '#11121700'],
        [0.78, '#14172000'],
        [1, '#fafaff55']
    ],
    slotWall: [
        [0, '#303135'],
        [0.45, '#5a5e65'],
        [1, '#222428']
    ],
    face: [
        [0, '#939da7'],
        [0.11, '#e0e4e7'],
        [0.33, '#acb2ba'],
        [0.51, '#d9dce0'],
        [0.66, '#fbfcfd'],
        [0.87, '#c1c6cb'],
        [1, '#858b95']
    ],
    topCap: [
        [0, '#f6f7fa'],
        [0.15, '#88909b'],
        [0.41, '#b4bac0'],
        [0.72, '#f5f7fa'],
        [0.84, '#ffffff'],
        [0.88, '#d2d9e1'],
        [1, '#a8b0b9']
    ],
    bottomCap: [
        [0, '#aab0b9'],
        [0.15, '#818891'],
        [0.27, '#777f89'],
        [0.48, '#44494f'],
        [0.77, '#2b2d33'],
        [1, '#737982']
    ],
    reflection: [
        [0, '#ffffff00'],
        [0.48, '#ffffff30'],
        [1, '#ffffff00']
    ],
    edge: [
        [0, '#ffffffb0'],
        [0.32, '#fff2'],
        [0.48, '#fff9'],
        [0.7, '#fff6'],
        [1, '#fff1']
    ],
    seam: [
        [0, '#05090f88'],
        [0.17, '#080d153d'],
        [1, '#18212900']
    ],
    castShadow: [
        [0, '#03091758'],
        [0.48, '#050a1233'],
        [0.91, '#10152011'],
        [1, '#18212900']
    ],
    hingeShade: [
        [0, '#07111e00'],
        [0.6, '#07111e0d'],
        [0.95, '#1119243a'],
        [1, '#11192440']
    ],
    slot: [
        [0, '#242628'],
        [0.18, '#4a4c50'],
        [0.8, '#32373b'],
        [1, '#1b1f25']
    ],
    glass: [
        [0, '#fffc'],
        [0.11, '#ffffff7a'],
        [0.98, '#fff1'],
        [1, '#fff8']
    ],
    panel: [
        [0, '#08090b'],
        [0.54, '#35383a'],
        [0.57, '#292d31'],
        [1, '#14171b']
    ]
} satisfies Record<string, Stops>;

export function sculpture(canvas: HTMLCanvasElement) {
    const c = canvas.getContext('2d')!,
        brush = document.createElement('canvas');
    brush.width = 256;
    brush.height = 640;
    const g = brush.getContext('2d')!,
        grain = g.createImageData(256, 640);
    let seed = 1327;
    const random = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
    for (let y = 0, i = 0; y < 640; y++) {
        let v = random() - 0.5;
        for (let x = 0; x < 256; x++, i += 4) {
            v = 0.92 * v + 0.08 * (random() - 0.5);
            const n = (random() - 0.5) * 34 + v * 130;
            grain.data[i] = grain.data[i + 1] = grain.data[i + 2] = n < 0 ? 0 : 255;
            grain.data[i + 3] = Math.abs(n);
        }
    }
    g.putImageData(grain, 0, 0);
    const metal = c.createPattern(brush, 'repeat')!;
    metal.setTransform(new DOMMatrix().scale(0.7, 0.44));
    function ramp(x: number, y: number, u: number, v: number, stops: Stops) {
        const fill = c.createLinearGradient(x, y, u, v);
        for (const [offset, color] of stops) fill.addColorStop(offset, color);
        return fill;
    }
    function box(
        x: number,
        y: number,
        w: number,
        h: number,
        color: string | CanvasGradient | CanvasPattern,
        r = 0
    ) {
        c.fillStyle = color;
        if (!r) return c.fillRect(x, y, w, h);
        c.beginPath();
        c.roundRect(x, y, w, h, r);
        c.fill();
    }
    function trace(color: string, w: number) {
        c.lineWidth = w;
        c.strokeStyle = color;
        c.stroke();
    }
    function inset(x: number, y: number, w: number, h: number, on: number) {
        box(x - 1.4, y - 1.4, w + 2.8, h + 3, '#fafcff80', 2);
        box(x - 1.5, y - 1.8, w + 3, h + 2.6, '#212225', 2);
        c.save();
        c.shadowColor = '#ff5400';
        c.shadowBlur = on * 18;
        box(x, y, w, h, on > 0.5 ? '#ff761e' : '#e66115', 1.3);
        c.globalAlpha = on;
        box(x + 1.5, y + 1.5, w - 3, h - 3, '#ffd79d', 1);
        c.restore();
    }
    function arrow(x: number, y: number, s: number, angle: number) {
        c.save();
        c.translate(x, y);
        c.rotate(angle);
        c.scale(s, s);
        c.beginPath();
        c.moveTo(-0.76, -0.88);
        c.lineTo(0.88, 0);
        c.lineTo(-0.76, 0.88);
        c.closePath();
        c.lineJoin = 'round';
        trace('#4a382c', 0.28);
        trace('#f57422', 0.21);
        c.fillStyle = '#ff791e';
        c.fill();
        c.restore();
    }
    return (open: number, tilt: number, light: (index: number) => number) => {
        const d = Math.min(2, Math.max(1.5, devicePixelRatio || 1)),
            w = Math.round(canvas.clientWidth * d);
        if (!w) return;
        if (canvas.width !== w) {
            canvas.width = w;
            canvas.height = w;
        }
        c.setTransform(1, 0, 0, 1, 0, 0);
        c.clearRect(0, 0, w, w);
        const scale = w / 698;
        c.setTransform(scale, 0, 0, scale, w / 2, w / 2);
        // The lower half of the rear slab passes behind its neighbour.
        for (let part = 4; part >= 0; part--) {
            const i = Math.min(3, part);
            const p = (part === 0 || part === 3 ? -1 : 1) * open;
            const a = 0.36 * p - tilt,
                b = Math.sqrt(1 - a * a),
                k = (0.12 - 0.32 * p) / (b + 0.12 * a),
                z = 0.64 - 0.04 * p * p - a * k;
            // Lean about the feet rather than sliding them across the floor.
            const x = (i - 2) * 67 + 29 + tilt * 258;
            const y =
                    (1.5 - i) * 8 + (i === 3 ? 0 : p * 12) - 16 * (1 - open * open) - p * tilt * 88,
                lamp = light(i),
                outer = i === 0 || i === 3;
            const h = 298,
                r = 32,
                l = h - r,
                width = 65,
                A = Math.hypot(1, k);
            if (part !== 3) {
                c.save();
                c.translate(x + a * h + 4, y + b * h + Math.max(0, -k) * 56 - 9);
                c.scale(1, 0.145);
                const contact = c.createRadialGradient(0, 0, 0, 0, 0, 110);
                contact.addColorStop(0, '#010204');
                contact.addColorStop(0.34, '#010204ed');
                contact.addColorStop(1, '#01020400');
                box(-110, -110, 220, 220, contact);
                c.restore();
            }
            c.save();
            c.translate(x, y);
            if (i === 3) {
                // The pivot stays level while the two halves rotate in opposite directions.
                box(-8, -15, 73, 31, ramp(0, -15, 0, 16, metalStops.pivot), 7);
                c.beginPath();
                c.rect(-224, part === 4 ? 4 : -366, 448, 370);
                c.clip();
            }
            c.transform(1, -0.12, a, b, 0, 0);
            // The narrow side, including the two quarter-round ends.
            c.save();
            c.transform(z, k, 0, 1, 0, 0);
            c.translate(-100, 0);
            c.beginPath();
            c.roundRect(0, -h, 100, h * 2, r);
            c.fillStyle = ramp(-250, -h, 170, h, metalStops.side);
            c.fill();
            trace('#d8dde4', 1);
            c.clip();
            box(0, -h, 100, h * 2, ramp(0, 0, 100, 0, metalStops.sideBevel));
            box(0, -h, 100, h * 2, metal);
            if (i) box(0, -h, 100, h * 2, ramp(0, -h, 0, h, metalStops.sideShade));
            if (outer) {
                box(0, -22, 100, 44, ramp(0, -22, 0, 22, metalStops.slotBevel));
                box(0, -15, 100, 30, '#16181c');
                box(0, -11, 100, 22, ramp(0, 0, 100, 0, metalStops.slotWall));
                if (i === 0) {
                    inset(12, -4, 76, 8, lamp);
                    arrow(48, -258, 10, 0.25 * p);
                    arrow(48, 258, 10, Math.PI + 0.25 * p);
                    arrow(48, -43, 17, -Math.PI / 2 - 0.03 * p);
                    arrow(48, 43, 17, Math.PI / 2 - 0.03 * p);
                } else inset(36, -107, 8, 68, lamp);
            } else if (i === 1) {
                inset(18, 55, 7, 68, lamp);
                arrow(58, 255, 11, 0.25 * p);
                arrow(44, -255, 10, Math.PI + 0.25 * p);
            }
            c.restore();
            // Sweep the visible curved edge parallel to the slab width.
            c.beginPath();
            function curve(end: number) {
                const phi = Math.acos((end * k) / A),
                    angles = [];
                for (let j = 0; j <= 20; j++) angles.push((phi * j) / 20);
                if (phi > Math.PI / 2)
                    angles.splice(
                        Math.ceil((Math.PI * 10) / phi),
                        0,
                        Math.PI / 2,
                        Math.PI / 2 + 0.0001
                    );
                for (const edge of [0, width]) {
                    for (const t of angles) {
                        const u = r * (1 - Math.cos(t)) + (t > Math.PI / 2 ? 100 - 2 * r : 0);
                        c.lineTo(
                            (end < 0 ? edge : width - edge) - z * u,
                            end * (l + r * Math.sin(t)) - k * u
                        );
                    }
                    angles.reverse();
                }
                return end * (l + r * A) - k * (end * k < 0 ? 100 - r : r);
            }
            const top = curve(-1),
                bottom = curve(1);
            c.closePath();
            const sheen = tilt * 760 - 12 * i - 24 * (1 - open);
            c.fillStyle = ramp(-80, -l + sheen, 112, l + sheen, metalStops.face);
            c.fill();
            c.lineJoin = 'round';
            trace('#21252d', 1);
            c.save();
            c.clip();
            box(-85, top, 180, -l - top + 1, ramp(0, top, 0, -l, metalStops.topCap));
            box(-85, l, 180, bottom - l, ramp(0, l, 0, bottom, metalStops.bottomCap));
            // A soft strip of reflected light travels across the brushed face.
            const glint = 110 * p + tilt * 1280;
            box(0, -l, width, 2 * l, ramp(0, glint - 88, 54, glint + 88, metalStops.reflection));
            box(-85, top, 180, 680, metal);
            box(1, -l, 2, l * 2, ramp(0, -l, 0, l, metalStops.edge));
            box(width - 3, -l, 2, l * 2, '#ffffff4a');
            if (i > 0) {
                const split = (i === 1 ? -1 : 1) * open * 138;
                const edge = outer ? 0.4 : 1;
                c.globalAlpha = edge;
                box(-85, top, 180, 680, ramp(1, 0, 38, 0, metalStops.seam));
                c.globalAlpha = open;
                box(-85, top, 180, 680, ramp(1, 0, 66, split, metalStops.castShadow));
                if (i < 3) {
                    // The leading slab shades its neighbours across the hinge.
                    const depth = -62 - i * 40 + sheen * 0.5;
                    box(-85, top, 180, 680, ramp(0, depth, 58, depth - 45, metalStops.hingeShade));
                }
                c.globalAlpha = 1;
            }
            if (outer) {
                box(0, -16, width, 32, '#0e1014');
                box(0, -12, width, 24, ramp(0, 0, width, 0, metalStops.slot));
                inset(7, -5, width - 14, 10, lamp);
                box(25, -12, 13, 24, ramp(25, 0, 38, 0, metalStops.glass));
                box(39, -12, 1, 24, '#0006');
                box(0, -18, width, 2, '#fff9');
                box(0, 16, width, 3, '#58606b');
            } else if (i === 2) {
                for (const yy of [-210, 154]) {
                    box(0, yy, width, 55, ramp(0, yy, width, yy + 30, metalStops.panel));
                    box(0, yy + 55, width, 1.3, '#ffffffad');
                }
                inset(9, -108, 22, 10, lamp);
            } else inset(10, -4, 45, 8, lamp);
            c.restore();
            // Bevel on the exposed edge.
            box(0, -l, 1.1, l * 2, '#ffffff9a');
            box(width - 1.4, -l, 1.4, l * 2, '#03091355');
            c.restore();
        }
    };
}
