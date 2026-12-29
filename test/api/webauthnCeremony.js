const crypto = require('crypto')
const expect = require('chai').expect
const superagent = require('superagent')
const { isoCBOR } = require('@simplewebauthn/server/helpers')

const userSchema = require('../../src/models/user')

// A whole registration and sign-in with a software authenticator and real
// signatures. webauthn.js stubs the verification and therefore cannot notice a
// wrong expected origin, e.g. http:// behind the HTTPS proxy.
describe('api/v2/webauthn.js with real signatures', function () {
  const baseUrl = 'http://localhost:3111'
  const adminToken = 'da39a3ee5e6b4b0d3255bfef95601890afd80709'
  const username = 'trudesk'
  const domain = 'tickets.example.test'
  const previousDomain = process.env.DOMAIN

  const clear = () => userSchema.updateOne(
    { username },
    { $set: { webauthnCredentials: [] }, $unset: { webauthnChallenge: 1 }, $pull: { accessTokens: { deviceId: 'ceremony' } } }
  )

  beforeEach(function () {
    process.env.DOMAIN = domain
    return clear()
  })

  afterEach(function () {
    if (previousDomain === undefined) delete process.env.DOMAIN
    else process.env.DOMAIN = previousDomain
    return clear()
  })

  const post = (path, body, token) => {
    const req = superagent.post(baseUrl + '/api/v2/webauthn/' + path).ok(() => true)
    if (token) req.set('accesstoken', token)
    return req.send(body)
  }

  function authenticator (origin) {
    const { publicKey, privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' })
    const id = crypto.randomBytes(32)
    const sha256 = data => crypto.createHash('sha256').update(data).digest()
    const clientData = (type, challenge) => Buffer.from(JSON.stringify({ type, challenge, origin, crossOrigin: false }))
    // Flags: user present 0x01, user verified 0x04, credential data 0x40
    const authData = (rpId, flags, rest = Buffer.alloc(0)) =>
      Buffer.concat([sha256(rpId), Buffer.from([flags, 0, 0, 0, 0]), rest])
    const credential = response => ({
      id: id.toString('base64url'),
      rawId: id.toString('base64url'),
      type: 'public-key',
      clientExtensionResults: {},
      response
    })

    return {
      create (options) {
        const jwk = publicKey.export({ format: 'jwk' })
        const cose = Buffer.from(isoCBOR.encode(new Map([
          [1, 2], [3, -7], [-1, 1],
          [-2, new Uint8Array(Buffer.from(jwk.x, 'base64url'))],
          [-3, new Uint8Array(Buffer.from(jwk.y, 'base64url'))]
        ])))
        const data = authData(options.rp.id, 0x45, Buffer.concat([Buffer.alloc(16), Buffer.from([0, id.length]), id, cose]))
        const attestation = isoCBOR.encode(new Map([['fmt', 'none'], ['attStmt', new Map()], ['authData', new Uint8Array(data)]]))
        return credential({
          clientDataJSON: clientData('webauthn.create', options.challenge).toString('base64url'),
          attestationObject: Buffer.from(attestation).toString('base64url'),
          transports: ['internal']
        })
      },
      get (options) {
        const data = authData(options.rpId, 0x05)
        const client = clientData('webauthn.get', options.challenge)
        return credential({
          clientDataJSON: client.toString('base64url'),
          authenticatorData: data.toString('base64url'),
          signature: crypto.sign('sha256', Buffer.concat([data, sha256(client)]), privateKey).toString('base64url')
        })
      }
    }
  }

  async function register (device) {
    const { options } = (await post('register/options', {}, adminToken)).body
    expect(options.rp.id).to.equal(domain)
    expect(options.authenticatorSelection.userVerification).to.equal('required')
    return post('register/verify', { response: device.create(options), deviceLabel: 'Test' }, adminToken)
  }

  it('registers a passkey over HTTPS and signs in with it', async function () {
    const device = authenticator('https://' + domain)
    const registered = await register(device)
    expect(registered.body).to.deep.equal({ success: true })

    const { options } = (await post('auth/options', { username })).body
    expect(options.userVerification).to.equal('required')
    const res = await post('auth/verify', { username, response: device.get(options), deviceId: 'ceremony' })
    expect(res.status).to.equal(200)

    const check = await superagent.get(baseUrl + '/api/v2/login').set('accesstoken', res.body.accessToken).ok(() => true)
    expect(check.status).to.equal(200)
  })

  it('refuses a passkey created on another site', async function () {
    const res = await register(authenticator('https://evil.example.test'))
    expect(res.status).to.equal(500)
    const user = await userSchema.findOne({ username }).select('+webauthnCredentials')
    expect(user.webauthnCredentials).to.have.lengthOf(0)
  })
})
