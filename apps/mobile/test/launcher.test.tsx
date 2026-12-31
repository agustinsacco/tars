import { act, fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import { Alert, AppState } from 'react-native';
import { Launcher } from '../src/Launcher';

const mockCompanion = {
    supportsUpdates: true,
    supportsReminders: true,
    updates: jest.fn(),
    saved: jest.fn(),
    inspect: jest.fn(),
    start: jest.fn(),
    claim: jest.fn(),
    open: jest.fn(),
    scan: jest.fn(),
    forget: jest.fn(),
    lastIssue: jest.fn(),
    reminderStatus: jest.fn(),
    setReminders: jest.fn()
};
jest.mock('../modules/tars-companion', () => ({
    __esModule: true,
    get default() {
        return mockCompanion;
    }
}));

jest.mock(
    'react-native-safe-area-context',
    () => jest.requireActual('react-native-safe-area-context/jest/mock').default
);

const origin = 'https://stark.example.ts.net:7820';
const invite = { url: origin, code: 'ABCD-1234', fingerprint: 'AAAA-BBBB' };

beforeEach(() => {
    jest.useFakeTimers();
    for (const value of Object.values(mockCompanion))
        if (typeof value === 'function') value.mockReset();
    mockCompanion.saved.mockResolvedValue(null);
    mockCompanion.lastIssue.mockResolvedValue(null);
    mockCompanion.reminderStatus.mockResolvedValue('off');
    mockCompanion.open.mockResolvedValue(null);
    AppState.currentState = 'active';
});
afterEach(() => jest.useRealTimers());

test('a paired phone opens the conversation at once', async () => {
    mockCompanion.saved.mockResolvedValue(origin);
    await render(<Launcher />);
    await waitFor(() => expect(mockCompanion.open).toHaveBeenCalledTimes(1));
    expect(await screen.findByText('Your host')).toBeTruthy();
    expect(screen.getByText(origin)).toBeTruthy();
    expect(mockCompanion.forget).not.toHaveBeenCalled();
});

test('pairs from a scanned invite only after the owner compares the fingerprint', async () => {
    mockCompanion.scan.mockResolvedValue(JSON.stringify(invite));
    mockCompanion.inspect.mockResolvedValue({ origin, fingerprint: invite.fingerprint });
    mockCompanion.start.mockResolvedValue('request-1');
    mockCompanion.claim.mockResolvedValueOnce(false).mockResolvedValue(true);
    await render(<Launcher />);
    await fireEvent.press(await screen.findByText('Scan invite QR'));
    expect(await screen.findByText(/INVITE SCANNED/)).toBeTruthy();
    await fireEvent.press(screen.getByText('Check host'));
    expect(await screen.findByText(invite.fingerprint)).toBeTruthy();
    expect(mockCompanion.inspect).toHaveBeenCalledWith(origin, invite.fingerprint);
    expect(mockCompanion.start).not.toHaveBeenCalled();
    await fireEvent.press(screen.getByText('Matches · Request pairing'));
    expect(await screen.findByText('request-1')).toBeTruthy();
    mockCompanion.saved.mockResolvedValue(origin);
    await act(() => jest.advanceTimersByTimeAsync(1600));
    expect(mockCompanion.open).not.toHaveBeenCalled();
    await act(() => jest.advanceTimersByTimeAsync(1600));
    await waitFor(() => expect(mockCompanion.open).toHaveBeenCalledTimes(1));
});

test('changing the address drops the scanned code and fingerprint', async () => {
    mockCompanion.scan.mockResolvedValue(JSON.stringify(invite));
    mockCompanion.inspect.mockResolvedValue({ origin, fingerprint: invite.fingerprint });
    await render(<Launcher />);
    await fireEvent.press(await screen.findByText('Scan invite QR'));
    await screen.findByText(/INVITE SCANNED/);
    await fireEvent.changeText(screen.getByLabelText('Private HTTPS host'), 'https://other.ts.net');
    expect(screen.queryByText(/INVITE SCANNED/)).toBeNull();
    expect(screen.getByLabelText('One-time code').props.value).toBe('');
    await fireEvent.press(screen.getByText('Check host'));
    expect(mockCompanion.inspect).not.toHaveBeenCalled();
});

test('an unreachable host retries, keeps the pairing and never forgets it', async () => {
    mockCompanion.saved.mockResolvedValue(origin);
    mockCompanion.open.mockResolvedValueOnce('NETWORK').mockResolvedValue(null);
    mockCompanion.lastIssue.mockResolvedValue('NETWORK');
    await render(<Launcher />);
    expect(await screen.findByText(/Cannot reach Tars/)).toBeTruthy();
    expect(screen.getByText('Retrying automatically…')).toBeTruthy();
    await act(() => jest.advanceTimersByTimeAsync(2500));
    await waitFor(() => expect(mockCompanion.open).toHaveBeenCalledTimes(2));
    expect(mockCompanion.forget).not.toHaveBeenCalled();
});

test('a locked key store is not shown as an unpaired phone', async () => {
    mockCompanion.saved.mockRejectedValue(new Error('Cannot unlock the saved pairing.'));
    await render(<Launcher />);
    expect(await screen.findByText('Cannot unlock the saved pairing.')).toBeTruthy();
    expect(screen.queryByText('Pair this phone')).toBeNull();
    expect(mockCompanion.open).not.toHaveBeenCalled();
});

test('forgets the phone only after the owner confirms', async () => {
    mockCompanion.saved.mockResolvedValue(origin);
    const alert = jest.spyOn(Alert, 'alert').mockImplementation(() => {});
    await render(<Launcher />);
    await fireEvent.press(await screen.findByText('Forget this phone'));
    expect(mockCompanion.forget).not.toHaveBeenCalled();
    const confirm = alert.mock.calls[0]![2]!.find((button) => button.text === 'Forget')!;
    await act(async () => confirm.onPress!());
    expect(mockCompanion.forget).toHaveBeenCalledTimes(1);
    expect(await screen.findByText('Pair this phone')).toBeTruthy();
});
