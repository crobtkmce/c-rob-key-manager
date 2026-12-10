# ESP32 Battery Monitoring Hardware & Firmware Contract

This repository contains the C-ROB Smart Key Locker web application and Supabase backend. The ESP32 firmware source is maintained separately; this document specifies the exact hardware wiring and `locker-device` Edge Function payload required to report real physical battery telemetry.

## 1. Required Hardware & ADC Pin Configuration

- **ADC Pin:** Use an **ADC1** input-only pin such as **`GPIO34`** or **`GPIO35`** (do **not** use ADC2 pins like GPIO0/2/4/12–15/25–27, as ADC2 is unavailable while Wi-Fi is active on ESP32).
- **Voltage Divider:** ESP32 ADC inputs are **3.3 V max** (recommended linear range ≤ 2.6 V with `ADC_11db`).
  - **For 1S Li-Ion / LiPo (3.0 V – 4.2 V):**
    - `R1 = 100 kΩ` (Battery `+` → `GPIO34`)
    - `R2 = 100 kΩ` (GPIO34 → `GND`)
    - Divider ratio = `0.5` (`V_bat = V_adc * 2.0`), max `V_adc = 2.10 V`.
  - **For 3S Li-Ion / 12V SLA (9.0 V – 12.6 V / 13.5 V):**
    - `R1 = 100 kΩ` (Battery `+` → `GPIO34`)
    - `R2 = 22 kΩ` (GPIO34 → `GND`)
    - Divider ratio = `22 / 122` (`V_bat = V_adc * 5.545`), max `V_adc ≈ 2.43 V`.
  - Add a **100 nF ceramic capacitor** between `GPIO34` and `GND` to filter switching noise.
  - Connect **common ground** between the battery negative terminal and ESP32 `GND`.

## 2. ESP32 Firmware Snippet (Arduino / ESP-IDF)

```cpp
#define BATTERY_ADC_PIN 34
#define DIVIDER_RATIO   2.0f   // 2.0 for 100k/100k (1S Li-Ion); 5.545 for 100k/22k (3S/12V)

float readBatteryVoltage() {
  uint32_t sumMv = 0;
  const int samples = 16;
  for (int i = 0; i < samples; i++) {
    sumMv += analogReadMilliVolts(BATTERY_ADC_PIN);
    delay(2);
  }
  float adcVolts = (sumMv / (float)samples) / 1000.0f;
  return adcVolts * DIVIDER_RATIO;
}

// 1S Li-Ion / LiPo piecewise discharge curve (3.00V = 0%, 4.20V = 100%)
float voltageToPercent1S(float v) {
  if (v >= 4.20f) return 100.0f;
  if (v <= 3.00f) return 0.0f;
  if (v >= 3.85f) return 60.0f + (v - 3.85f) / (4.20f - 3.85f) * 40.0f;
  if (v >= 3.65f) return 20.0f + (v - 3.65f) / (3.85f - 3.65f) * 40.0f;
  return (v - 3.00f) / (3.65f - 3.00f) * 20.0f;
}
```

## 3. Supabase `locker-device` Payload

Include `battery_percentage` and `battery_voltage` in the existing periodic `heartbeat` POST to `/functions/v1/locker-device` (authenticated with `x-device-secret: <DEVICE_SECRET>`):

```json
{
  "action": "heartbeat",
  "device_id": "CROB_LOCKER_01",
  "ip_address": "192.168.1.50",
  "wifi_status": "RSSI -58 dBm",
  "device_state": "idle",
  "battery_percentage": 76.4,
  "battery_voltage": 3.94
}
```

Alternatively, send a standalone `battery_telemetry` action:

```json
{
  "action": "battery_telemetry",
  "device_id": "CROB_LOCKER_01",
  "battery_percentage": 18.5,
  "battery_voltage": 3.59
}
```
