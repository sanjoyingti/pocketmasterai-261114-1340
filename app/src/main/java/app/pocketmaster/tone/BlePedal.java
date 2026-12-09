package app.pocketmaster.tone;

import android.Manifest;
import android.annotation.SuppressLint;
import android.app.Activity;
import android.bluetooth.BluetoothAdapter;
import android.bluetooth.BluetoothDevice;
import android.bluetooth.BluetoothGatt;
import android.bluetooth.BluetoothGattCallback;
import android.bluetooth.BluetoothGattCharacteristic;
import android.bluetooth.BluetoothGattDescriptor;
import android.bluetooth.BluetoothGattService;
import android.bluetooth.BluetoothManager;
import android.bluetooth.BluetoothProfile;
import android.bluetooth.le.BluetoothLeScanner;
import android.bluetooth.le.ScanCallback;
import android.bluetooth.le.ScanResult;
import android.bluetooth.le.ScanSettings;
import android.content.Context;
import android.content.pm.PackageManager;
import android.os.Build;
import android.os.Handler;
import android.os.ParcelUuid;

import org.json.JSONArray;
import org.json.JSONObject;

import java.util.ArrayDeque;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.UUID;

/**
 * Bluetooth LE link to the Pocket Master.
 *
 * The pedal exposes the BLE-MIDI service, but with a simplified packet layout (80 80 F0 .. F7),
 * so Android's own Bluetooth-MIDI layer cannot be used: it would mangle those packets. This class
 * talks to the GATT characteristic directly and passes raw packets to and from the page, which
 * frames them exactly like PocketEdit does.
 */
@SuppressLint("MissingPermission")
final class BlePedal {
    interface Events {
        void scanDone(String devicesJson, String error);
        void opened(boolean ok, String error);
        void closed();
        void packet(byte[] data);
    }

    static final int PERMISSION_REQUEST = 71;
    private static final UUID SERVICE = UUID.fromString("03b80e5a-ede8-4b33-a751-6ce34ec4c700");
    private static final UUID CHARACTERISTIC = UUID.fromString("7772e5db-3868-4112-a1a9-f2669d106bf3");
    private static final UUID CCCD = UUID.fromString("00002902-0000-1000-8000-00805f9b34fb");

    private final Activity activity;
    private final Handler main;
    private final Events events;
    private final Object lock = new Object();

    private BluetoothLeScanner scanner;
    private ScanCallback scanCallback;
    private final Map<String, JSONObject> found = new LinkedHashMap<>();
    private int pendingScanMs = 0;
    private final Runnable finishTask = this::finishScan;

    private BluetoothGatt gatt;
    private BluetoothGattCharacteristic characteristic;
    private boolean ready = false;
    private boolean opening = false;
    private int mtu = 23;
    private final ArrayDeque<byte[]> queue = new ArrayDeque<>();
    private boolean writing = false;
    private int writeRetries = 0;

    BlePedal(Activity activity, Handler main, Events events) {
        this.activity = activity;
        this.main = main;
        this.events = events;
    }

    private BluetoothAdapter adapter() {
        BluetoothManager m = (BluetoothManager) activity.getSystemService(Context.BLUETOOTH_SERVICE);
        return m == null ? null : m.getAdapter();
    }

    private String[] missingPermissions() {
        List<String> need = new ArrayList<>();
        String[] wanted = Build.VERSION.SDK_INT >= 31
                ? new String[]{Manifest.permission.BLUETOOTH_SCAN, Manifest.permission.BLUETOOTH_CONNECT}
                : new String[]{Manifest.permission.ACCESS_FINE_LOCATION};
        for (String p : wanted) {
            if (activity.checkSelfPermission(p) != PackageManager.PERMISSION_GRANTED) need.add(p);
        }
        return need.toArray(new String[0]);
    }

    // ------------------------------------------------------------------ scan
    /** Look for the pedal for up to `ms` milliseconds. Must be called on the main thread. */
    void scan(int ms) {
        String[] need = missingPermissions();
        if (need.length > 0) {
            pendingScanMs = ms;
            activity.requestPermissions(need, PERMISSION_REQUEST);
            return;
        }
        startScan(ms);
    }

    void onPermissionResult(int[] results) {
        boolean ok = results.length > 0;
        for (int r : results) ok = ok && r == PackageManager.PERMISSION_GRANTED;
        if (ok) startScan(pendingScanMs > 0 ? pendingScanMs : 4000);
        else events.scanDone("[]", Build.VERSION.SDK_INT >= 31
                ? "Bluetooth permission was not allowed. Allow \"Nearby devices\" for Tone AI in the phone's app settings."
                : "Location permission was not allowed. This Android version needs it to search for Bluetooth devices.");
    }

    private void startScan(int ms) {
        stopScan();
        BluetoothAdapter a = adapter();
        if (a == null) { events.scanDone("[]", "This phone has no Bluetooth."); return; }
        if (!a.isEnabled()) { events.scanDone("[]", "Bluetooth is switched off on the phone."); return; }
        scanner = a.getBluetoothLeScanner();
        if (scanner == null) { events.scanDone("[]", "Bluetooth is not ready. Switch it off and on again."); return; }
        found.clear();
        scanCallback = new ScanCallback() {
            @Override
            public void onScanResult(int callbackType, ScanResult result) {
                BluetoothDevice d = result.getDevice();
                if (d == null) return;
                String name = result.getScanRecord() != null ? result.getScanRecord().getDeviceName() : null;
                if (name == null) {
                    try { name = d.getName(); } catch (SecurityException ignored) { }
                }
                boolean midi = false;
                List<ParcelUuid> uuids = result.getScanRecord() != null ? result.getScanRecord().getServiceUuids() : null;
                if (uuids != null) for (ParcelUuid u : uuids) if (SERVICE.equals(u.getUuid())) midi = true;
                String lower = name == null ? "" : name.toLowerCase();
                boolean named = lower.contains("sonic") || lower.contains("pocket") || lower.contains("master");
                if (!midi && !named) return;
                if (!found.containsKey(d.getAddress())) {
                    try {
                        JSONObject o = new JSONObject();
                        o.put("id", "ble:" + d.getAddress());
                        o.put("name", name == null || name.isEmpty() ? "Bluetooth MIDI device" : name);
                        o.put("link", "bluetooth");
                        found.put(d.getAddress(), o);
                    } catch (Exception ignored) { }
                    if (named) main.postDelayed(finishTask, 250);   // that is the pedal: no need to wait
                }
            }

            @Override
            public void onScanFailed(int errorCode) {
                stopScan();
                events.scanDone("[]", "The Bluetooth search could not start (code " + errorCode + ").");
            }
        };
        try {
            scanner.startScan(null, new ScanSettings.Builder().setScanMode(ScanSettings.SCAN_MODE_LOW_LATENCY).build(), scanCallback);
        } catch (Exception e) {
            scanCallback = null;
            events.scanDone("[]", "The Bluetooth search could not start: " + e.getMessage());
            return;
        }
        main.postDelayed(finishTask, Math.max(1500, ms));
    }

    private void stopScan() {
        main.removeCallbacks(finishTask);
        if (scanner != null && scanCallback != null) {
            try { scanner.stopScan(scanCallback); } catch (Exception ignored) { }
        }
        scanCallback = null;
    }

    private void finishScan() {
        if (scanCallback == null) return;          // already reported
        stopScan();
        JSONArray arr = new JSONArray();
        for (JSONObject o : found.values()) arr.put(o);
        events.scanDone(arr.toString(), "");
    }

    // ------------------------------------------------------------------ connection
    /** Connect to a device found by scan(). Must be called on the main thread. */
    void open(String address) {
        close();
        BluetoothAdapter a = adapter();
        if (a == null || !a.isEnabled()) { events.opened(false, "Bluetooth is switched off on the phone."); return; }
        try {
            BluetoothDevice d = a.getRemoteDevice(address);
            synchronized (lock) {
                opening = true;
                gatt = d.connectGatt(activity, false, callback, BluetoothDevice.TRANSPORT_LE);
            }
        } catch (Exception e) {
            events.opened(false, "Could not start the Bluetooth connection: " + e.getMessage());
        }
    }

    void close() {
        synchronized (lock) {
            ready = false;
            opening = false;
            queue.clear();
            writing = false;
            characteristic = null;
            if (gatt != null) {
                try { gatt.disconnect(); gatt.close(); } catch (Exception ignored) { }
                gatt = null;
            }
        }
    }

    boolean isOpen() {
        synchronized (lock) { return ready; }
    }

    /** Largest packet the link carries in one write. */
    int maxPacket() {
        synchronized (lock) { return Math.max(20, mtu - 3); }
    }

    /** Queue raw packets for the pedal; they are written strictly in order. */
    boolean send(List<byte[]> packets) {
        synchronized (lock) {
            if (!ready || gatt == null || characteristic == null) return false;
            queue.addAll(packets);
            pump();
            return true;
        }
    }

    @SuppressWarnings("deprecation")
    private void pump() {
        synchronized (lock) {
            if (writing || queue.isEmpty() || gatt == null || characteristic == null) return;
            byte[] p = queue.peek();
            boolean noResponse = (characteristic.getProperties() & BluetoothGattCharacteristic.PROPERTY_WRITE_NO_RESPONSE) != 0;
            characteristic.setWriteType(noResponse ? BluetoothGattCharacteristic.WRITE_TYPE_NO_RESPONSE
                    : BluetoothGattCharacteristic.WRITE_TYPE_DEFAULT);
            characteristic.setValue(p);
            if (gatt.writeCharacteristic(characteristic)) {
                queue.poll();
                writing = true;
                writeRetries = 0;
            } else if (++writeRetries < 60) {
                main.postDelayed(this::pump, 8);       // the radio is still busy with the previous packet
            } else {
                queue.clear();
                writeRetries = 0;
            }
        }
    }

    private void fail(String message) {
        boolean wasOpening;
        boolean wasReady;
        synchronized (lock) { wasOpening = opening; wasReady = ready; }
        close();
        if (wasOpening) events.opened(false, message);
        else if (wasReady) events.closed();
    }

    private final BluetoothGattCallback callback = new BluetoothGattCallback() {
        @Override
        public void onConnectionStateChange(BluetoothGatt g, int status, int newState) {
            if (g != gatt) return;
            if (newState == BluetoothProfile.STATE_CONNECTED && status == BluetoothGatt.GATT_SUCCESS) {
                g.requestConnectionPriority(BluetoothGatt.CONNECTION_PRIORITY_HIGH);
                if (!g.requestMtu(517)) g.discoverServices();
            } else {
                fail("the Bluetooth connection to the pedal dropped (status " + status + ")");
            }
        }

        @Override
        public void onMtuChanged(BluetoothGatt g, int newMtu, int status) {
            if (g != gatt) return;
            if (status == BluetoothGatt.GATT_SUCCESS) synchronized (lock) { mtu = newMtu; }
            g.discoverServices();
        }

        @Override
        @SuppressWarnings("deprecation")
        public void onServicesDiscovered(BluetoothGatt g, int status) {
            if (g != gatt) return;
            BluetoothGattService s = g.getService(SERVICE);
            BluetoothGattCharacteristic c = s == null ? null : s.getCharacteristic(CHARACTERISTIC);
            if (c == null) { fail("this Bluetooth device is not a Pocket Master (no MIDI service)"); return; }
            synchronized (lock) { characteristic = c; }
            g.setCharacteristicNotification(c, true);
            BluetoothGattDescriptor d = c.getDescriptor(CCCD);
            if (d == null) { becomeReady(); return; }
            d.setValue(BluetoothGattDescriptor.ENABLE_NOTIFICATION_VALUE);
            if (!g.writeDescriptor(d)) fail("could not switch on notifications from the pedal");
        }

        @Override
        public void onDescriptorWrite(BluetoothGatt g, BluetoothGattDescriptor d, int status) {
            if (g != gatt) return;
            if (status == BluetoothGatt.GATT_SUCCESS) becomeReady();
            else fail("the pedal refused notifications (status " + status + ")");
        }

        @Override
        @SuppressWarnings("deprecation")
        public void onCharacteristicChanged(BluetoothGatt g, BluetoothGattCharacteristic c) {
            byte[] v = c.getValue();
            if (g == gatt && v != null && v.length > 1) events.packet(v.clone());
        }

        @Override
        public void onCharacteristicWrite(BluetoothGatt g, BluetoothGattCharacteristic c, int status) {
            synchronized (lock) { writing = false; }
            pump();
        }
    };

    private void becomeReady() {
        synchronized (lock) { ready = true; opening = false; }
        events.opened(true, "");
    }
}
