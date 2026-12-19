# One Host, several entries

[中文指南](UNIFIED_ENTRY_MODEL.md)

Metasteer Host treats LAN and remote access as different entries into the same computer, not as two devices.

## Why the remote address used to fail

Every request passes a trust policy: the `Host` and `Origin` headers must match an authority the gateway registered. Only the LAN address was registered, so the moment a phone switched to `https://phone.example.com` or `https://203.0.113.9:38080`, both headers failed the check and the gateway answered 403. The panel still showed the remote channel as ready while the phone could not use it at all.

## How it works now

- **One identity.** LAN, self-hosted FRP (both the VPS-Caddy TLS mode and the self-signed ingress), Cloudflared, CPolar, Tailscale, a self-hosted origin and account P2P all report the same `instanceId`. The self-signed FRP ingress still signs its certificate with the pairing CA, but the identity it returns belongs to the computer.
- **One pairing.** Every gateway shares the same `AccessController` and device store, so pairing, renewal and revocation on any entry apply to all of them immediately.
- **One entry table** (`src/host-entries.ts`). Only `ready` channels are listed, LAN comes first, and duplicate addresses collapse into one.
- **Checked per request.** The gateway hands the entry table to the trust policy as a live source and re-reads it on every request: a tunnel that becomes ready is usable on the next request, and a tunnel that drops out stops being accepted at once.
- **Delivered with the readable endpoints.** `/mobile-access/metadata`, `/mobile-access/discovery` and `remote/status` return `entries`. The native `pair` / `renew` / `probe` responses keep their original field set: released apps compare the key set exactly and reject any extra field.
- **Every remote channel can become ready.** `remote/status` checks the selected remote provider (FRP, Cloudflared, CPolar, Tailscale, self-hosted origin) and returns `remoteReady: true`, `remotePath`, its `origin`, `provider`, and the full `entries` list once that provider reaches `ready`; otherwise it reports readable reasons such as `remote-starting`, `remote-error`, or `remote-off`.
- **One pairing across entries on the phone.** iOS switches between LAN and remote entries automatically, using system trust for public TLS entries and CA pinning for the self-signed FRP ingress while accepting only known Host identities; Android and HarmonyOS can pair, renew, and work normally on public entries that have no `/mobile-access/ca.cer`.

## Guarantees

| Topic | Behaviour |
| --- | --- |
| Unknown host or origin | still 403 |
| Port spelling | `https://host` equals `https://host:443`; non-default ports must be spelled out |
| Start-up order | a tunnel that comes up after the gateway is usable immediately |
| Tunnel loss | removed from the table on the next refresh |
| Data plane | the same API, WebSocket, file and image extensions on every entry |

## Verify locally

```sh
npx vitest run tests/host-entries.test.ts tests/host-entries-gateway.test.ts tests/remote-status.test.ts --pool=threads --maxWorkers=1
```

The first file covers deduplication, `ready` filtering and ordering. The second starts a real gateway and sends raw `Host` / `Origin` headers to `/mobile-access/metadata`: public entries answer 200, unknown hosts and origins answer 403, and an entry that disappears answers 403 again.