const message = document.querySelector<HTMLElement>('.status')!;
const template = document.querySelector<HTMLTemplateElement>('.copy-control')!;
let timer: number;

export function announce(text: string) {
    clearTimeout(timer);
    message.textContent = text;
    timer = window.setTimeout(() => (message.textContent = ''), 2400);
}

for (const code of document.querySelectorAll('pre > code')) {
    const button = template.content.firstElementChild!.cloneNode(true) as HTMLButtonElement;
    const text = code.textContent!.replace(/\n$/, '');
    button.ariaLabel = code.matches('.language-sh') ? `Copy ${text}` : 'Copy text';
    button.onclick = async () => {
        try {
            await navigator.clipboard.writeText(text);
            announce('Copied');
        } catch {
            getSelection()?.selectAllChildren(code);
            announce('Text selected. Use your device’s Copy command.');
        }
    };
    code.after(button);
}

const drawer = document.querySelector('dialog');
if (drawer) {
    const mobile = matchMedia('(max-width: 950px)');
    const rail = document.querySelector('.rail')!;
    const guides = document.querySelector('#guides')!;
    const menu = document.querySelector<HTMLButtonElement>('#menu')!;
    const placeNav = () => {
        drawer.close();
        (mobile.matches ? drawer : rail).append(guides);
        menu.hidden = !mobile.matches;
    };
    placeNav();
    mobile.onchange = placeNav;
    menu.onclick = () => drawer.showModal();
    drawer.onclose = () => {
        // Turning a tablet can hide the button while the drawer is open.
        const target = menu.hidden ? guides.querySelector<HTMLElement>('[aria-current]') : menu;
        target?.focus({ preventScroll: true });
    };
    drawer.onclick = (event) => {
        if (event.target === drawer && event.clientX > drawer.offsetWidth) drawer.close();
    };
}

const progress = document.querySelector('.progress');
if (progress) {
    const links = [...progress.querySelectorAll('a')];
    const steps = [...document.querySelectorAll('.steps h2')];
    const label = progress.querySelector('span')!;
    let current = 0;
    function update() {
        const atEnd = Math.ceil(innerHeight + scrollY) >= document.documentElement.scrollHeight;
        const passed = steps.filter((el) => el.getBoundingClientRect().top < innerHeight * 0.45);
        const n = atEnd ? steps.length : passed.length || 1;
        if (current === n) return;
        current = n;
        label.textContent = `Step ${n} of ${steps.length}`;
        links.forEach((link, i) => {
            link.ariaCurrent = i === n - 1 ? 'step' : null;
            link.classList.toggle('done', i < n - 1);
        });
    }
    update();
    addEventListener('scroll', update, { passive: true });
    addEventListener('resize', update);
}
