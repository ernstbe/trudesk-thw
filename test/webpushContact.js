const expect = require('chai').expect
const sinon = require('sinon')
const webPushLib = require('web-push')
const winston = require('winston')

const userSchema = require('../src/models/user')
const webpush = require('../src/webpush')

describe('web push contact address and failures', function () {
  const previousDomain = process.env.DOMAIN

  afterEach(async function () {
    sinon.restore()
    if (previousDomain === undefined) delete process.env.DOMAIN
    else process.env.DOMAIN = previousDomain
    await webpush.init()
  })

  async function subject () {
    const spy = sinon.spy(webPushLib, 'setVapidDetails')
    await webpush.init()
    return spy.lastCall.args[0]
  }

  it('uses the public domain', async function () {
    process.env.DOMAIN = 'tickets.example.test'
    expect(await subject()).to.equal('https://tickets.example.test')
  })

  it('never falls back to a local address, which Apple refuses', async function () {
    delete process.env.DOMAIN
    expect(await subject()).to.match(/^https:\/\//).and.not.match(/local/)
  })

  it('logs the service and the reason, but not the device address, and keeps the device', async function () {
    await webpush.init()
    const user = { pushSubscriptions: [{ endpoint: 'https://web.push.apple.com/secret-device', keys: { p256dh: 'a', auth: 'b' } }] }
    sinon.stub(userSchema, 'findById').returns({ select: () => ({ exec: async () => user }) })
    sinon.stub(webPushLib, 'sendNotification').rejects(
      Object.assign(new Error('Received unexpected response code'), { statusCode: 403, body: '{"reason":"BadJwtToken"}' })
    )
    const warn = sinon.stub(winston, 'warn')

    expect(await webpush.sendToUser('someone', { title: 'x' })).to.deep.equal({ sent: 0, removed: 0 })
    const line = warn.lastCall.args[0]
    expect(line).to.include('web.push.apple.com (403)').and.include('BadJwtToken')
    expect(line).to.not.include('secret-device')
  })
})
