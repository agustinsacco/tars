const paths = {
    attach: 'M20 11 11 20a6 6 0 0 1-8-9l9-9a4 4 0 0 1 6 6L9 17a2 2 0 0 1-3-3l9-9',
    camera: 'M3 6h4l2-3h6l2 3h4v14H3zM16 13a4 4 0 1 1-8 0 4 4 0 0 1 8 0',
    photo: 'M3 3h18v18H3zM3 17l6-6 5 5 3-3 4 4M17 8a1.5 1.5 0 1 1-3 0 1.5 1.5 0 0 1 3 0',
    file: 'M5 3h9l5 5v13H5zM14 3v5h5M9 12h6m-6 4h4',
    copy: 'M8 8h12v13H8zM4 16H3V3h12v1',
    quote: 'M5 15h5V6H3v7h7q0 6-6 6M16 15h5V6h-7v7h7q0 6-6 6',
    search: 'M17 10a7 7 0 1 1-14 0 7 7 0 0 1 14 0m-2 5 6 6',
    latest: 'M12 4v16m-7-7 7 7 7-7'
};

export function ChatIcon({ name }: { name: keyof typeof paths }) {
    return (
        <svg
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.65"
            strokeLinecap="round"
            strokeLinejoin="round"
            aria-hidden="true"
        >
            <path d={paths[name]} />
        </svg>
    );
}
