/* eslint-disable no-unused-expressions */
const expect = require('chai').expect
const superagent = require('superagent')
const ioClient = require('socket.io-client')

const userSchema = require('../../src/models/user')
const roleSchema = require('../../src/models/role')

// Changing a password must sign out every other device, no matter which way
// it was changed. The device used for it stays signed in.
describe('password change signs out other devices', function () {
  this.timeout(15000)

  const baseUrl = 'http://localhost:3111'
  const adminToken = 'da39a3ee5e6b4b0d3255bfef95601890afd80709'
  const username = 'signout.user'
  const oldPassword = 'Signout-Test-1'
  const newPassword = 'Signout-Test-2'

  beforeEach(async function () {
    await userSchema.deleteMany({ username })
    const role = (await roleSchema.getRoles()).find(r => r.normalized === 'admin')
    const entry = name => ({ token: 'signout-' + name, deviceId: name, createdAt: new Date(), lastUsedAt: new Date() })
    await userSchema.create({
      username,
      password: oldPassword,
      fullname: 'Signout User',
      email: 'signout@example.test',
      role: role._id,
      accessToken: 'signout-legacy',
      accessTokens: [entry('phone'), entry('laptop'), entry('tablet')]
    })
  })

  after(() => userSchema.deleteMany({ username }))

  const call = (method, path, token, body) =>
    superagent(method, baseUrl + path).set('accesstoken', token).send(body).ok(() => true)

  async function signedIn () {
    const result = []
    for (const name of ['phone', 'laptop', 'tablet', 'legacy']) {
      const res = await superagent.get(baseUrl + '/api/v1/tickets/count').set('accesstoken', 'signout-' + name).ok(() => true)
      if (res.status !== 401) result.push(name)
    }
    return result
  }

  async function webLogin () {
    const agent = superagent.agent()
    await agent.post(baseUrl + '/login').send({ 'login-username': username, 'login-password': oldPassword }).ok(() => true)
    expect(await webSignedIn(agent)).to.equal(true)
    return agent
  }

  async function webSignedIn (agent) {
    const res = await agent.get(baseUrl + '/api/v2/account/sessions').ok(() => true)
    return res.status === 200
  }

  const change = { currentPassword: oldPassword, newPassword, confirmPassword: newPassword }

  it('starts with every device signed in', async function () {
    expect(await signedIn()).to.deep.equal(['phone', 'laptop', 'tablet', 'legacy'])
  })

  it('own change in the app keeps only this device', async function () {
    const web = await webLogin()
    const res = await call('POST', '/api/v2/accounts/profile/update-password', 'signout-laptop', change)
    expect(res.status).to.equal(200)
    expect(await signedIn()).to.deep.equal(['laptop'])
    expect(await webSignedIn(web)).to.equal(false)
  })

  it('own change in the web UI keeps only this web session', async function () {
    const web = await webLogin()
    const other = await webLogin()
    const res = await web.post(baseUrl + '/api/v2/accounts/profile/update-password').send(change).ok(() => true)
    expect(res.status).to.equal(200)
    expect(await signedIn()).to.deep.equal([])
    expect(await webSignedIn(web)).to.equal(true)
    expect(await webSignedIn(other)).to.equal(false)
  })

  it('own change over the v1 profile keeps only this device', async function () {
    const res = await call('PUT', '/api/v1/profile', 'signout-phone', { aPassword: newPassword, aPassConfirm: newPassword })
    expect(res.status).to.equal(200)
    expect(await signedIn()).to.deep.equal(['phone'])
  })

  it('a password set by an admin signs out every device (v2 and v1)', async function () {
    const v2 = await call('PUT', '/api/v2/accounts/' + username, adminToken, { password: newPassword, passwordConfirm: newPassword })
    expect(v2.status).to.equal(200)
    expect(await signedIn()).to.deep.equal([])

    await userSchema.updateOne({ username }, { $set: { accessToken: 'signout-legacy' } })
    const v1 = await call('PUT', '/api/v1/users/' + username, adminToken, { aPass: oldPassword, aPassConfirm: oldPassword, saveGroups: false })
    expect(v1.status).to.equal(200)
    expect(await signedIn()).to.deep.equal([])
  })

  it('a wrong current password or an edit without a password changes nothing', async function () {
    const wrong = await call('POST', '/api/v2/accounts/profile/update-password', 'signout-laptop', { ...change, currentPassword: 'nope' })
    expect(wrong.status).to.equal(400)
    const edit = await call('PUT', '/api/v2/accounts/' + username, adminToken, { title: 'Neu' })
    expect(edit.status).to.equal(200)
    expect(await signedIn()).to.deep.equal(['phone', 'laptop', 'tablet', 'legacy'])
  })

  it('closes live connections; only the current device gets back in', async function () {
    const connect = name => new Promise(function (resolve, reject) {
      const socket = ioClient(baseUrl, { query: { token: 'signout-' + name }, forceNew: true, reconnectionDelay: 100, reconnectionDelayMax: 200 })
      socket.once('connect', () => resolve(socket))
      setTimeout(() => reject(new Error('socket connect timeout')), 5000).unref()
    })
    const laptop = await connect('laptop')
    const phone = await connect('phone')
    try {
      const dropped = Promise.all([laptop, phone].map(s => new Promise(resolve => s.once('disconnect', resolve))))
      const back = dropped.then(() => new Promise(resolve => laptop.once('connect', resolve)))
      await call('POST', '/api/v2/accounts/profile/update-password', 'signout-laptop', change)
      await back
      await new Promise(resolve => setTimeout(resolve, 600))
      expect(laptop.connected).to.equal(true)
      expect(phone.connected).to.equal(false)
    } finally {
      laptop.disconnect()
      phone.disconnect()
    }
  })
})
