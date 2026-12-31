import React, { useEffect, useRef, useState } from 'react';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import companion, { type Identity, type ReminderStatus } from '../modules/tars-companion';
import { recovery, readInvite } from './recovery';
import {
    Alert,
    AppState,
    Image,
    KeyboardAvoidingView,
    Linking,
    PermissionsAndroid,
    Platform,
    Pressable,
    ScrollView,
    StyleSheet,
    Text,
    TextInput,
    View
} from 'react-native';

const logo = require('../assets/tars.png');

function Action({
    label,
    onPress,
    disabled = false,
    secondary = false
}: {
    label: string;
    onPress(): void;
    disabled?: boolean;
    secondary?: boolean;
}) {
    return (
        <Pressable
            accessibilityRole="button"
            disabled={disabled}
            onPress={onPress}
            style={({ pressed }) => [
                styles.action,
                secondary && styles.secondary,
                (disabled || pressed) && styles.dim
            ]}
        >
            <Text style={[styles.buttonText, secondary && styles.text]}>{label}</Text>
        </Pressable>
    );
}

export function Launcher() {
    const insets = useSafeAreaInsets();
    const hostInput = useRef<React.ComponentRef<typeof TextInput>>(null);
    const [url, setUrl] = useState('');
    const [code, setCode] = useState('');
    const [name, setName] = useState('Android');
    const [expected, setExpected] = useState('');
    const [identity, setIdentity] = useState<Identity>();
    const [pending, setPending] = useState('');
    const [saved, setSaved] = useState<string | null>(null);
    const [reminders, setReminders] = useState<ReminderStatus>('off');
    const [busy, setBusy] = useState(true);
    const [launching, setLaunching] = useState(true);
    const [lastIssue, setLastIssue] = useState<string | null>(null);
    const [manual, setManual] = useState(false);
    const [retry, setRetry] = useState<{ delay: number; attempt: number }>();
    const [foreground, setForeground] = useState(AppState.currentState === 'active');
    const [claiming, setClaiming] = useState(false);
    const [error, setError] = useState('');

    async function run(action: () => Promise<void>) {
        setError('');
        setBusy(true);
        try {
            await action();
        } catch (e) {
            setError(e instanceof Error ? e.message : 'Could not connect.');
        } finally {
            setBusy(false);
        }
    }

    async function open(attempt = 0) {
        setRetry(undefined);
        setLaunching(true);
        try {
            const status = await companion.open();
            const origin = await companion.saved();
            setSaved(origin);
            const { message, delay } = recovery(status, attempt);
            setError(message);
            if (origin && delay) setRetry({ delay, attempt: attempt + 1 });
            setLastIssue(origin ? await companion.lastIssue().catch(() => null) : null);
            if (origin) setReminders(await companion.reminderStatus().catch(() => 'off' as const));
        } finally {
            setLaunching(false);
        }
    }

    useEffect(() => {
        const subscription = AppState.addEventListener('change', (state) => {
            setForeground(state === 'active');
            if (state === 'active') void companion.reminderStatus().then(setReminders, () => {});
        });
        return () => subscription.remove();
    }, []);

    useEffect(() => {
        void run(async () => {
            let origin;
            try {
                origin = await companion.saved();
            } catch (error) {
                setSaved('Locked pairing');
                throw error;
            }
            setSaved(origin);
            if (origin) await open();
        }).finally(() => setLaunching(false));
    }, []);

    useEffect(() => {
        if (!retry || !foreground || busy || !saved) return;
        const timer = setTimeout(() => {
            if (AppState.currentState === 'active') void run(() => open(retry.attempt));
        }, retry.delay);
        return () => clearTimeout(timer);
    }, [retry, foreground, busy, saved]);

    useEffect(() => {
        if (!pending) return;
        let active = true;
        async function poll() {
            setClaiming(true);
            try {
                if (await companion.claim()) {
                    setPending('');
                    setIdentity(undefined);
                    setExpected('');
                    await run(async () => {
                        setSaved(await companion.saved());
                        await open();
                    });
                } else if (active) timer = setTimeout(poll, 1600);
            } catch {
                setError('Approval unavailable. Check your host and start a new invite.');
                setIdentity(undefined);
                setPending('');
            } finally {
                setClaiming(false);
            }
        }
        let timer = setTimeout(poll, 1600);
        return () => {
            active = false;
            clearTimeout(timer);
        };
    }, [pending]);

    useEffect(() => {
        if (manual && !busy && foreground) {
            hostInput.current?.focus();
            setManual(false);
        }
    }, [manual, busy, foreground]);

    async function scan() {
        const raw = await companion.scan();
        if (raw === '') {
            setManual(true);
            return;
        }
        if (!raw) return;
        const invite = readInvite(raw);
        setUrl(invite.url);
        setCode(invite.code);
        setExpected(invite.fingerprint);
    }

    async function changeReminders(enabled: boolean) {
        if (enabled && Platform.OS === 'android' && Platform.Version >= 33) {
            const permission = await PermissionsAndroid.request(
                PermissionsAndroid.PERMISSIONS.POST_NOTIFICATIONS
            );
            if (permission !== PermissionsAndroid.RESULTS.GRANTED)
                throw Error(
                    'Android blocked notifications. Check this app’s notification settings and try again.'
                );
        }
        const status = await companion.setReminders(enabled);
        if (enabled && status === 'blocked')
            throw Error(
                'Android blocked reminders. Check this app’s notification settings and try again.'
            );
        setReminders(status);
    }

    function forget() {
        setRetry(undefined);
        Alert.alert(
            'Forget this phone?',
            'This deletes the local key and cancels phone reminders. Revoke this device on your host too.',
            [
                { text: 'Cancel', style: 'cancel' },
                {
                    text: 'Forget',
                    style: 'destructive',
                    onPress: () =>
                        run(async () => {
                            await companion.forget();
                            setSaved(null);
                            setReminders('off');
                            setUrl('');
                            setExpected('');
                            setCode('');
                        })
                }
            ]
        );
    }

    if (launching)
        return (
            <View style={styles.launch} accessible accessibilityLabel="Opening Tars">
                <Image source={logo} style={{ width: 96, height: 96 }} />
                <Text style={[styles.wordmark, styles.launchWordmark]}>TARS</Text>
                <Text style={styles.kicker}>VERIFYING CONNECTION…</Text>
            </View>
        );
    return (
        <KeyboardAvoidingView
            behavior="padding"
            style={[
                styles.page,
                {
                    paddingTop: insets.top,
                    paddingRight: insets.right,
                    paddingBottom: insets.bottom,
                    paddingLeft: insets.left
                }
            ]}
        >
            <ScrollView contentContainerStyle={styles.scroll} keyboardShouldPersistTaps="handled">
                <View style={styles.content}>
                    <View style={styles.brand}>
                        <Image source={logo} style={styles.logo} />
                        <Text style={styles.wordmark}>TARS</Text>
                    </View>
                    <Text style={styles.kicker}>
                        {saved
                            ? 'PRIVATE CONNECTION'
                            : pending
                              ? '03  /  APPROVE'
                              : identity
                                ? '02  /  VERIFY'
                                : '01  /  CONNECT'}
                    </Text>
                    <Text accessibilityRole="header" style={styles.heading}>
                        {saved
                            ? 'Your host'
                            : pending
                              ? 'Approve on your host'
                              : identity
                                ? 'Check the fingerprint'
                                : 'Pair this phone'}
                    </Text>
                    {saved ? (
                        <>
                            <Text style={styles.mono}>{saved}</Text>
                            {!!lastIssue && (
                                <Text style={styles.kicker}>
                                    LAST CONNECTION ISSUE · {lastIssue}
                                </Text>
                            )}
                            {!!error && (
                                <Text accessibilityRole="alert" style={styles.error}>
                                    {error}
                                </Text>
                            )}
                            {retry && (
                                <Text accessibilityLiveRegion="polite" style={styles.copy}>
                                    Retrying automatically…
                                </Text>
                            )}
                            <Action
                                label={busy ? 'Opening…' : error ? 'Retry connection' : 'Open Tars'}
                                disabled={busy}
                                onPress={() => run(open)}
                            />
                            {retry && (
                                <Action
                                    label="Stop retrying"
                                    secondary
                                    onPress={() => setRetry(undefined)}
                                />
                            )}
                            {saved !== 'Locked pairing' && companion.supportsReminders && (
                                <>
                                    <Text accessibilityRole="header" style={styles.kicker}>
                                        PHONE REMINDER NOTIFICATIONS
                                    </Text>
                                    <Text accessibilityLiveRegion="polite" style={styles.copy}>
                                        {reminders === 'on'
                                            ? 'On for this phone. '
                                            : reminders === 'paused'
                                              ? 'Paused until the host verifies this phone. '
                                              : reminders === 'blocked'
                                                ? 'Paused: Android notifications are blocked. '
                                                : 'Off for this phone. '}
                                        Alerts show no reminder details. The phone must reach your
                                        private Tars host; Android can delay checks. Inbox still
                                        works without phone alerts.
                                    </Text>
                                    <Action
                                        label={
                                            reminders === 'off'
                                                ? 'Enable on this phone'
                                                : 'Disable on this phone'
                                        }
                                        secondary
                                        disabled={busy}
                                        onPress={() =>
                                            run(() => changeReminders(reminders === 'off'))
                                        }
                                    />
                                    <Action
                                        label="Android app settings"
                                        secondary
                                        disabled={busy}
                                        onPress={() => run(Linking.openSettings)}
                                    />
                                </>
                            )}
                            <Action
                                label="Forget this phone"
                                secondary
                                disabled={busy}
                                onPress={forget}
                            />
                        </>
                    ) : pending ? (
                        <>
                            <Text style={styles.copy}>
                                Only approve if this request ID matches the one on your terminal.
                            </Text>
                            <Text selectable style={styles.mono}>
                                {pending}
                            </Text>
                            <Text accessibilityLiveRegion="polite" style={styles.kicker}>
                                WAITING FOR APPROVAL…
                            </Text>
                            <Action
                                label="Stop waiting"
                                secondary
                                disabled={claiming}
                                onPress={() => {
                                    setPending('');
                                    setIdentity(undefined);
                                }}
                            />
                        </>
                    ) : identity ? (
                        <>
                            <Text style={styles.copy}>
                                Compare both values with your terminal before sharing the invite
                                code.
                            </Text>
                            <Text style={styles.mono}>{identity.origin}</Text>
                            <Text selectable style={styles.mono}>
                                {identity.fingerprint}
                            </Text>
                            <Text style={styles.copy}>
                                This host will provide the app and answer your requests. Microphone
                                access is optional.
                            </Text>
                            <Action
                                label={busy ? 'Requesting approval…' : 'Matches · Request pairing'}
                                disabled={busy}
                                onPress={() =>
                                    run(async () => {
                                        setPending(await companion.start(code.trim(), name.trim()));
                                        setCode('');
                                    })
                                }
                            />
                            <Action
                                label="Go back"
                                secondary
                                disabled={busy}
                                onPress={() => {
                                    setError('');
                                    setIdentity(undefined);
                                }}
                            />
                        </>
                    ) : (
                        <>
                            <Text style={styles.copy}>
                                On your host, run <Text style={styles.text}>tars pair</Text>.
                                Connect to your private network, then scan or enter the invite.
                            </Text>
                            <Action
                                label={expected ? 'Scan again' : 'Scan invite QR'}
                                secondary={!!expected}
                                disabled={busy}
                                onPress={() => run(scan)}
                            />
                            {expected ? (
                                <Text accessibilityLiveRegion="polite" style={styles.kicker}>
                                    INVITE SCANNED · CHECK THE HOST BELOW
                                </Text>
                            ) : (
                                <Text style={styles.kicker}>OR ENTER MANUALLY</Text>
                            )}
                            <Text style={styles.label}>Private HTTPS host</Text>
                            <TextInput
                                ref={hostInput}
                                accessibilityLabel="Private HTTPS host"
                                style={styles.input}
                                value={url}
                                onChangeText={(value) => {
                                    setUrl(value);
                                    if (expected) setCode('');
                                    setExpected('');
                                }}
                                autoCapitalize="none"
                                keyboardType="url"
                                autoCorrect={false}
                                editable={!busy}
                                maxLength={512}
                                placeholder="https://host.example.ts.net"
                                placeholderTextColor="#88888f"
                            />
                            <Text style={styles.label}>One-time code</Text>
                            <TextInput
                                accessibilityLabel="One-time code"
                                style={styles.input}
                                value={code}
                                secureTextEntry
                                autoCapitalize="none"
                                autoCorrect={false}
                                autoComplete="off"
                                editable={!busy}
                                maxLength={256}
                                onChangeText={setCode}
                            />
                            <Text style={styles.label}>Device name</Text>
                            <TextInput
                                accessibilityLabel="Device name"
                                style={styles.input}
                                value={name}
                                maxLength={48}
                                editable={!busy}
                                onChangeText={setName}
                            />
                            <Action
                                label={busy ? 'Checking…' : 'Check host'}
                                disabled={busy || !url.trim() || !code.trim() || !name.trim()}
                                onPress={() =>
                                    run(async () =>
                                        setIdentity(await companion.inspect(url.trim(), expected))
                                    )
                                }
                            />
                        </>
                    )}
                    {companion.supportsUpdates && (
                        <Action
                            secondary
                            label="Check for Android updates"
                            disabled={busy}
                            onPress={() => companion.updates()}
                        />
                    )}
                    {!saved && !!error && (
                        <Text accessibilityRole="alert" style={styles.error}>
                            {error}
                        </Text>
                    )}
                </View>
            </ScrollView>
        </KeyboardAvoidingView>
    );
}

const styles = StyleSheet.create({
    launch: { flex: 1, alignItems: 'center', justifyContent: 'center', backgroundColor: '#050505' },
    launchWordmark: {
        fontSize: 17,
        letterSpacing: 4.6,
        paddingLeft: 5,
        marginTop: 16,
        marginBottom: 22
    },
    page: { flex: 1, backgroundColor: '#050505' },
    scroll: { flexGrow: 1, justifyContent: 'center', alignItems: 'center', padding: 24 },
    content: { width: '100%', maxWidth: 440, gap: 12 },
    brand: { flexDirection: 'row', alignItems: 'center', gap: 12, marginBottom: 18 },
    logo: { width: 52, height: 52 },
    wordmark: { fontWeight: '700', fontSize: 18, letterSpacing: 4, color: '#e4e4e7' },
    kicker: { fontFamily: 'monospace', fontSize: 12, color: '#fb923c', letterSpacing: 1 },
    heading: { fontSize: 32, color: '#fafafa', fontWeight: '600', letterSpacing: -1 },
    text: { color: '#fafafa' },
    copy: { color: '#bcbcc3', fontSize: 16, lineHeight: 24 },
    label: { color: '#e4e4e7', fontSize: 14, marginTop: 4 },
    input: {
        borderRadius: 12,
        borderWidth: 1,
        borderColor: '#38383e',
        paddingHorizontal: 16,
        minHeight: 50,
        color: '#fafafa',
        fontSize: 16,
        backgroundColor: '#0c0c0e'
    },
    mono: {
        color: '#fafafa',
        fontFamily: 'monospace',
        fontSize: 16,
        backgroundColor: '#151517',
        padding: 16,
        borderRadius: 12
    },
    action: {
        backgroundColor: '#fb923c',
        borderRadius: 14,
        padding: 16,
        marginTop: 6,
        alignItems: 'center'
    },
    buttonText: { fontSize: 16, fontWeight: '600', color: '#050505' },
    secondary: { backgroundColor: '#161619', borderWidth: 1, borderColor: '#323236' },
    dim: { opacity: 0.5 },
    error: { color: '#fdba74', fontSize: 16 }
});
