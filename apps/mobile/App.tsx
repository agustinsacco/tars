import React, { useEffect, useState } from 'react';
import {
    Alert,
    Image,
    NativeModules,
    Pressable,
    ScrollView,
    StyleSheet,
    Text,
    TextInput,
    View
} from 'react-native';

type Identity = { origin: string; fingerprint: string };
type Pairing = {
    saved(): Promise<string | null>;
    inspect(url: string, expected: string): Promise<Identity>;
    start(code: string, name: string): Promise<string>;
    claim(): Promise<boolean>;
    open(): Promise<string | null>;
    scan(): Promise<string | null>;
    forget(): Promise<void>;
};
const pairing: Pairing = NativeModules.TarsPairing;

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

export default function App() {
    const [url, setUrl] = useState('');
    const [code, setCode] = useState('');
    const [name, setName] = useState('Android');
    const [expected, setExpected] = useState('');
    const [identity, setIdentity] = useState<Identity>();
    const [pending, setPending] = useState('');
    const [saved, setSaved] = useState<string | null>(null);
    const [busy, setBusy] = useState(true);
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

    async function open() {
        const status = await pairing.open();
        setSaved(await pairing.saved());
        if (status) setError(status);
    }

    useEffect(() => {
        void run(async () => {
            let origin;
            try {
                origin = await pairing.saved();
            } catch (error) {
                setSaved('Locked pairing');
                throw error;
            }
            setSaved(origin);
            if (origin) await open();
        });
    }, []);

    useEffect(() => {
        if (!pending) return;
        let active = true;
        async function poll() {
            setClaiming(true);
            try {
                if (await pairing.claim()) {
                    setPending('');
                    setIdentity(undefined);
                    setExpected('');
                    await run(async () => {
                        setSaved(await pairing.saved());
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

    async function scan() {
        const raw = await pairing.scan();
        if (!raw) return;
        try {
            const invite = JSON.parse(raw);
            if (
                ![invite.url, invite.code, invite.fingerprint].every(
                    (value) => typeof value === 'string' && value.trim()
                )
            )
                throw new Error();
            setUrl(invite.url);
            setCode(invite.code);
            setExpected(invite.fingerprint);
        } catch {
            throw new Error('Scan a Tars invite, or enter your host manually.');
        }
    }

    function forget() {
        Alert.alert(
            'Forget this phone?',
            'This deletes the local key. Revoke this device on your host too.',
            [
                { text: 'Cancel', style: 'cancel' },
                {
                    text: 'Forget',
                    style: 'destructive',
                    onPress: () =>
                        run(async () => {
                            await pairing.forget();
                            setSaved(null);
                            setUrl('');
                            setExpected('');
                            setCode('');
                        })
                }
            ]
        );
    }

    return (
        <ScrollView
            style={styles.page}
            contentContainerStyle={styles.scroll}
            keyboardShouldPersistTaps="handled"
        >
            <View style={styles.content}>
                <View style={styles.brand}>
                    <Image source={{ uri: 'tars' }} style={styles.logo} />
                    <Text style={styles.wordmark}>TARS</Text>
                </View>
                <Text style={styles.kicker}>PRIVATE CONNECTION / V2</Text>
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
                        <Action
                            label={busy ? 'Opening…' : 'Open Tars'}
                            disabled={busy}
                            onPress={() => run(open)}
                        />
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
                            Compare both values with your terminal before sharing the invite code.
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
                            label="Matches · Request pairing"
                            disabled={busy}
                            onPress={() =>
                                run(async () => {
                                    setPending(await pairing.start(code.trim(), name.trim()));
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
                            On your host, run <Text style={styles.text}>tars pair</Text>. Connect to
                            your private network, then scan or enter the invite.
                        </Text>
                        <Action
                            label="Scan invite QR"
                            secondary
                            disabled={busy}
                            onPress={() => run(scan)}
                        />
                        <Text style={styles.label}>Private HTTPS host</Text>
                        <TextInput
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
                                    setIdentity(await pairing.inspect(url.trim(), expected))
                                )
                            }
                        />
                    </>
                )}
                {!!error && (
                    <Text accessibilityRole="alert" style={styles.error}>
                        {error}
                    </Text>
                )}
            </View>
        </ScrollView>
    );
}

const styles = StyleSheet.create({
    page: { backgroundColor: '#050505' },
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
