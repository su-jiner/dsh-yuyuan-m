import { describe, expect, it } from 'vitest'
import { DEFAULT_LISTEN_PORT, parseGatewayConfig } from '../src/config.js'
import { validateOriginListenPort } from '../src/origin-proxy-config.js'
import { validateCloudflaredTunnelPort } from '../src/cloudflared-tunnel.js'
import { FRP_RESERVED_PORTS, validateFrpPublicPort } from '../src/frp-config.js'

describe('default LAN gateway port', () => {
  it('defaults the plugin gateway listener to 6666', () => {
    expect(DEFAULT_LISTEN_PORT).toBe(6666)
    const config = parseGatewayConfig({
      listenHost: '127.0.0.1',
      upstreamOrigin: 'http://127.0.0.1:3080',
      stateFile: '/tmp/yuyuan-default-port-devices.json',
      tls: { mode: 'disabled' },
    })
    expect(config.listenPort).toBe(6666)
  })

  it('reserves 6666 for the LAN gateway in every remote provider', () => {
    expect(() => validateOriginListenPort(6666)).toThrow('origin_listen_port_reserved')
    expect(() => validateCloudflaredTunnelPort(6666)).toThrow('cloudflared_tunnel_port_reserved')
    expect(() => validateFrpPublicPort(6666)).toThrow('frp_settings_invalid')
    expect(FRP_RESERVED_PORTS).toContain(6666)
  })
})