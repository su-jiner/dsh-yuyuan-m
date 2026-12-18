# Managed Caddy

[中文](CADDY_MANAGED.md)

`dsh-yuyuan-m` can install managed Caddy on demand on Windows / Linux x64 to manage an HTTPS proxy and certificates. Existing Cloudflare Tunnel, cpolar, or external proxy setups remain available without migration.

## Requirements

Managed Caddy manages an HTTPS proxy and certificates; it is not NAT traversal. You need:

- a domain whose DNS-01 records can be updated with Tencent Cloud DNSPod credentials;
- a public HTTPS inbound port that reaches the DSH computer;
- router or cloud security-group forwarding from the public entry to the local Caddy port.

DNS-01 proves domain control but cannot bypass CGNAT, campus isolation, or unavailable inbound routing. Use Cloudflare Tunnel, cpolar, or FRP on an existing VPS for those networks. Only Tencent Cloud DNSPod credentials are supported in this mode.

```text
Mobile client / browser → public HTTPS hostname (Caddy terminates TLS)
                        → dedicated HTTP Gateway on 127.0.0.1
                        → current DSH WebServer
```

## Relationship to an external proxy

Both are upstream modes of the same own-proxy provider. External mode remains the default: you manage Nginx, Caddy, or another proxy, and the plugin provides the HTTP backend. Managed mode owns a separate Caddy child and loopback Gateway, stopping the previous mode before starting the next. External proxy settings and paired-device records are retained.

Configure the public HTTPS origin, DNS-01 credentials, and local HTTPS port separately. The public URL can use port 443 while the router forwards to local port 8443; the local HTTPS port range is 1024–65535, excluding reserved ports 3080, 6666, and 3444. Ensure the port is free and permit inbound HTTPS through the host firewall, router, or cloud security group. Never expose the loopback HTTP backend. Use a least-privilege DNS credential restricted to the target zone.

## Installation and startup

1. Open **Mobile access → Remote → Self-hosted connection → Own reverse proxy** and choose **Managed Caddy**.
2. Choose **Install managed Caddy** and confirm the download; the plugin verifies component size, SHA-256, and module versions and refuses to execute invalid files.
3. Enter the public HTTPS origin (for example `https://dsh.example.com`), select Tencent Cloud DNSPod, provide `SecretId` and `SecretKey` with zone permissions, and set the local HTTPS port (for example `8443`).
4. Point DNS at the public entry and, if needed, forward public TCP 443 to local 8443, then choose **Save and start Caddy**. The panel reports ready only after a computer-side public HTTPS probe validates the certificate and confirms the entry belongs to this DSH instance.
5. Generate a remote pairing QR code, pair from the client or a mobile browser, and verify page loading, session sync, and WebSockets over cellular data.

Initial DNS-01 issuance waits for DNS propagation and certificate issuance; keep the computer online and avoid repeated restarts that can trigger issuer limits. Managed mode creates no system service, PATH entry, startup item, or system trust certificate.

## Privacy and cleanup

Settings and DNS credentials are atomically stored in the plugin's private directory, and the Caddyfile contains only environment placeholders. The child receives only necessary DNS credentials and runtime environment, not unrelated API secrets. Certificates, private keys, caches, and runtime files stay in that directory.

Stopping access or changing provider waits for Caddy and Gateway termination while retaining settings and certificates. Confirming **Remove managed Caddy and configuration** deletes the managed binary, DNS credentials, certificate keys, logs, and caches without deleting other providers, LAN settings, or paired-device data.

Component distribution: <https://github.com/su-jiner/dsh-yuyuan-m> and China mirror <https://gitx.cn.xyaax.com/metasteer/metasteer-host-plugin>.