# C-ROB Smart Key Locker — Fingerprint Management & ESP32 API Contract

## 1. Device Authentication Configuration

- **Mechanism**: Bearer token authentication using `LOCKER_API_SECRET` (stored as a Supabase Edge Function secret, never in frontend `.env` or exposed to browser clients) + registered `esp32_id` check against `public.hardware_devices` (`is_active = true`) + 5-minute replay window on `esp32_timestamp` + `idempotency_key` deduplication.
- **Required Headers** (all ESP32 requests):
  ```http
  Content-Type: application/json
  Authorization: Bearer <LOCKER_API_SECRET>
  ```
- **Endpoint URL**:
  ```text
  POST https://<SUPABASE_PROJECT_REF>.supabase.co/functions/v1/iot-gateway
  ```
- **Base Request Envelope**:
  ```json
  {
    "action": "<action_name>",
    "esp32_id": "MAIN_DOOR_1",
    "esp32_timestamp": "2026-12-02T12:00:00Z",
    "idempotency_key": "MAIN_DOOR_1-1733140800-001"
  }
  ```

> **Security Note**: Never place `SUPABASE_SERVICE_ROLE_KEY` in the ESP32 firmware or frontend `.env`. The ESP32 only holds `LOCKER_API_SECRET`.

---

## 2. ESP32 Communication Operations (`iot-gateway`)

### 2.1 Periodic Heartbeat (`heartbeat`)
Send every 15–30 seconds to keep device status online in the Admin Dashboard and check for queued commands.

**Request**:
```json
{
  "action": "heartbeat",
  "esp32_id": "MAIN_DOOR_1",
  "esp32_timestamp": "2026-12-02T12:00:00Z",
  "idempotency_key": "hb-1733140800",
  "current_operation": "idle",
  "firmware_version": "2.1.0"
}
```
**Response (`200 OK`)**:
```json
{
  "success": true,
  "server_time": "2026-12-02T12:00:00.123Z",
  "pending_commands": 1
}
```

### 2.2 Fetch Pending Commands (`fetch_pending_commands`)
Called when `pending_commands > 0` or on a fast poll interval.

**Request**:
```json
{
  "action": "fetch_pending_commands",
  "esp32_id": "MAIN_DOOR_1",
  "esp32_timestamp": "2026-12-02T12:00:02Z",
  "idempotency_key": "fetch-1733140802"
}
```
**Response (`200 OK`)**:
```json
{
  "success": true,
  "commands": [
    {
      "command_id": "8f1c2e3a-...",
      "device_id": "MAIN_DOOR_1",
      "command_type": "ENROLL_FINGERPRINT",
      "payload": {
        "lcd_message": "Register Finger",
        "requested_by": "user-uuid"
      },
      "status": "pending",
      "created_at": "2026-12-02T12:00:01Z"
    }
  ]
}
```

### 2.3 Acknowledge Command Receipt (`acknowledge_command`)
Transitions command from `pending` to `processing` and updates `hardware_devices.current_operation`.

**Request**:
```json
{
  "action": "acknowledge_command",
  "esp32_id": "MAIN_DOOR_1",
  "esp32_timestamp": "2026-12-02T12:00:03Z",
  "idempotency_key": "ack-8f1c2e3a",
  "command_id": "8f1c2e3a-..."
}
```
**Response (`200 OK`)**:
```json
{
  "success": true,
  "command": {
    "command_id": "8f1c2e3a-...",
    "command_type": "ENROLL_FINGERPRINT",
    "status": "processing",
    "acknowledged_at": "2026-12-02T12:00:03.100Z"
  }
}
```

### 2.4 Report Enrollment Result (`report_enrollment`)
After displaying `"Register Finger"` on the I2C LCD and completing the 2-step `Adafruit_Fingerprint` capture & `createModel()` / `storeModel(id)`:

**Request (Success)**:
```json
{
  "action": "report_enrollment",
  "esp32_id": "MAIN_DOOR_1",
  "esp32_timestamp": "2026-12-02T12:00:18Z",
  "idempotency_key": "enroll-8f1c2e3a",
  "command_id": "8f1c2e3a-...",
  "success": true,
  "fingerprint_id": 4
}
```
**Response (Success `200 OK`)**:
```json
{
  "success": true,
  "fingerprint": {
    "id": "fp-uuid",
    "fingerprint_id": 4,
    "device_id": "MAIN_DOOR_1",
    "name": "Unnamed Fingerprint",
    "roll_number": "ROLLNO4",
    "status": "execom",
    "enrollment_status": "completed",
    "created_at": "2026-12-02T12:00:18.200Z"
  }
}
```

**Request (Failure)**:
```json
{
  "action": "report_enrollment",
  "esp32_id": "MAIN_DOOR_1",
  "esp32_timestamp": "2026-12-02T12:00:18Z",
  "idempotency_key": "enroll-fail-8f1c2e3a",
  "command_id": "8f1c2e3a-...",
  "success": false,
  "error_message": "Fingerprints did not match"
}
```

### 2.5 Report Deletion Result (`report_deletion`)
After running `finger.deleteModel(fingerprint_id)` on the sensor:

**Request**:
```json
{
  "action": "report_deletion",
  "esp32_id": "MAIN_DOOR_1",
  "esp32_timestamp": "2026-12-02T12:01:05Z",
  "idempotency_key": "del-cmd-uuid",
  "command_id": "del-cmd-uuid",
  "fingerprint_id": 4,
  "success": true
}
```
**Response (`200 OK`)**:
```json
{
  "success": true,
  "deleted": true,
  "fingerprint_id": 4
}
```

### 2.6 Verify Fingerprint on Scan (`verify_fingerprint`)
Called whenever `finger.fingerFastSearch()` returns a matched `fingerID`. Grants access **only** if `authorized === true` (`status === "execom"` and `enrollment_status === "completed"`).

**Request**:
```json
{
  "action": "verify_fingerprint",
  "esp32_id": "MAIN_DOOR_1",
  "esp32_timestamp": "2026-12-02T12:05:00Z",
  "idempotency_key": "verify-1733141100-4",
  "fingerprint_id": 4
}
```
**Response (`200 OK`)**:
```json
{
  "success": true,
  "authorized": true,
  "fingerprint_id": 4,
  "name": "Unnamed Fingerprint",
  "roll_number": "ROLLNO4",
  "status": "execom",
  "unlock_duration": 5000
}
```

### 2.7 Fetch Authorized Fingerprints (`fetch_authorized_fingerprints`)
**Request**:
```json
{
  "action": "fetch_authorized_fingerprints",
  "esp32_id": "MAIN_DOOR_1",
  "esp32_timestamp": "2026-12-02T12:06:00Z",
  "idempotency_key": "authlist-1733141160"
}
```
**Response (`200 OK`)**:
```json
{
  "success": true,
  "fingerprints": [
    {
      "fingerprint_id": 1,
      "name": "ExeCom Lead",
      "roll_number": "ROLLNO1",
      "status": "execom",
      "enrollment_status": "completed"
    }
  ]
}
```

### 2.8 Synchronize Fingerprint Records (`sync_fingerprints`)
**Request**:
```json
{
  "action": "sync_fingerprints",
  "esp32_id": "MAIN_DOOR_1",
  "esp32_timestamp": "2026-12-02T12:07:00Z",
  "idempotency_key": "sync-1733141220",
  "command_id": "optional-sync-cmd-uuid",
  "sensor_ids": [1, 2, 4]
}
```
**Response (`200 OK`)**:
```json
{
  "success": true,
  "authorized_fingerprints": [...],
  "missing_on_sensor": [],
  "extra_on_sensor": [],
  "synced_at": "2026-12-02T12:07:00.200Z"
}
```

---

## 3. Admin Dashboard Edge Function (`fingerprint-admin`)

- **Endpoint**: `POST https://<SUPABASE_PROJECT_REF>.supabase.co/functions/v1/fingerprint-admin`
- **Auth**: `Authorization: Bearer <admin_supabase_jwt>`
- **Actions**:
  - `{ "action": "enroll", "device_id": "MAIN_DOOR_1" }`
  - `{ "action": "rename", "id": "<uuid>", "name": "Alice (Secretary)", "roll_number": "CS23B001" }` (either or both `name` and `roll_number` may be provided)
  - `{ "action": "delete", "id": "<uuid>" }`
  - `{ "action": "sync", "device_id": "MAIN_DOOR_1" }`
  - `{ "action": "cancel_command", "command_id": "<uuid>" }`

---

## 4. Deployment Instructions

```bash
# 1. Apply the SQL migration
npx supabase db push

# 2. Ensure hardware secret is set (if not already set)
npx supabase secrets set LOCKER_API_SECRET="your-strong-hardware-secret"

# 3. Deploy Edge Functions
npx supabase functions deploy fingerprint-admin --no-verify-jwt
npx supabase functions deploy iot-gateway --no-verify-jwt
```
