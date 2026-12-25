# Firestore Security Specification (`security_spec.md`)

## 1. Data Invariants
1. **Strict Ownership Isolation**: Every cloud document under `/users/{userId}/...` belongs exclusively to the authenticated Google user whose `request.auth.uid == userId` and `email_verified == true`.
2. **Master Gate**: No child document (`churchAccounts`, `songs`, `presentations`, `schedules`, `customBibles`, `backgrounds`, or `private`) may be created unless the parent `/users/{userId}` document exists. No schedule item may be created unless `/users/{userId}/schedules/{scheduleId}` exists. No Bible chapter may be created unless `/users/{userId}/customBibles/{bibleId}` exists.
3. **PII Isolation**: User email is stored solely in `/users/{userId}/private/info` and is never readable by non-owners.
4. **No Self-Assigned Admin Roles**: Clients creating `/users/{userId}` can only set `role: "operator"`. `/admins/{adminUid}` is read-only to self/admins and denies all client writes.
5. **No Raw Media Blobs in Firestore**: `backgrounds.url` must match `^(https?://|/).+` (rejects `data:` base64 URIs). All string fields and array fields have strict size limits.
6. **Immutable Metadata & Strict Timestamps**: `ownerId` and `createdAt` cannot change after creation; `createdAt == request.time` on create and `updatedAt == request.time` on update.

## 2. The "Dirty Dozen" Attack Payloads
1. **Cross-User Song Read/Write**: User B attempts `get`/`create` on `/users/userA/songs/song1`. -> `PERMISSION_DENIED`
2. **Owner ID Spoofing**: User A creates `/users/userA/songs/song1` with `ownerId: "userB"`. -> `PERMISSION_DENIED`
3. **Unverified Email Bypass**: User with `email_verified: false` (even matching bootstrapped admin email) writes to `/users/userA/songs/song1`. -> `PERMISSION_DENIED`
4. **Self-Assigned Admin Escalation**: User A creates `/users/userA` with `role: "admin"`. -> `PERMISSION_DENIED`
5. **Shadow / Ghost Field Injection**: User A creates or updates a song with extra field `isVerified: true`. -> `PERMISSION_DENIED`
6. **ID Poisoning**: User A creates `/users/userA/songs/<200-char-or-invalid-char-id>`. -> `PERMISSION_DENIED`
7. **Base64 Media Blob Injection**: User A creates `/users/userA/backgrounds/bg1` with `url: "data:image/png;base64,iVBOR..."`. -> `PERMISSION_DENIED`
8. **Value Poisoning on Update**: User A updates `title` on a song to a boolean `true` or a 10,000-character string. -> `PERMISSION_DENIED`
9. **Client-Spoofed Timestamp**: User A creates a song with `createdAt: Timestamp(2020-01-01)` instead of `request.time`. -> `PERMISSION_DENIED`
10. **Orphaned Schedule Item**: User A creates `/users/userA/schedules/nonexistent/items/item1` without parent schedule header. -> `PERMISSION_DENIED`
11. **PII Leak Attempt**: User B reads `/users/userA/private/info`. -> `PERMISSION_DENIED`
12. **Blanket List Query Scraping**: User B runs `list` on `/users/userA/songs` or omits owner constraint. -> `PERMISSION_DENIED`
