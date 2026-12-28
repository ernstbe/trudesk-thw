const expect = require('chai').expect
const fs = require('fs')
const path = require('path')
const superagent = require('superagent')

const accountsController = require('../../src/controllers/accounts')
const userSchema = require('../../src/models/user')
const roleSchema = require('../../src/models/role')

const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
  'base64'
)

// Changing somebody else's preferences or picture needs the right to do so.
describe('own account only', function () {
  const baseUrl = 'http://localhost:3111'
  const uploads = path.join(__dirname, '../../public/uploads/users')
  const names = ['own.helper', 'own.other', 'own.agent', 'own.admin']
  const users = {}
  let server
  let port

  before(async function () {
    await userSchema.deleteMany({ username: { $in: names } })
    const roles = {}
    for (const r of await roleSchema.getRoles()) roles[r.normalized] = r._id
    const make = async (username, role) => {
      await userSchema.create({
        username, password: 'Own-Test-1', fullname: username, email: username + '@example.test', role, accessToken: username + '-token'
      })
      users[username] = await userSchema.findOne({ username })
    }
    await make('own.helper', roles.user)
    await make('own.other', roles.user)
    await make('own.agent', roles.support)
    await make('own.admin', roles.admin)

    // The web login only accepts admins, so the other roles call the controller directly.
    const app = require('express')()
    app.post('/:as', (req, res) => {
      req.user = users[req.params.as]
      accountsController.uploadImage(req, res)
    })
    await new Promise(resolve => {
      server = app.listen(0, '127.0.0.1', resolve)
    })
    port = server.address().port
  })

  after(async function () {
    server.close()
    for (const u of await userSchema.find({ username: { $in: names } })) {
      if (u.image) fs.rmSync(path.join(uploads, u.image), { force: true })
    }
    await userSchema.deleteMany({ username: { $in: names } })
  })

  const setPreference = (as, target, preference, value) =>
    superagent
      .put(`${baseUrl}/api/v1/users/${target}/updatepreferences`)
      .set('accesstoken', as + '-token')
      .send({ preference, value })
      .ok(() => true)
  const load = username => userSchema.findOne({ username })
  const upload = (as, target, { file = PNG, username = target, filename = 'a.png' } = {}) =>
    superagent
      .post(`http://127.0.0.1:${port}/${as}`)
      .field('username', username)
      .field('_id', String(users[target]._id))
      .attach('image', file, filename)
      .ok(() => true)

  it('lets users change their own preferences only', async function () {
    expect((await setPreference('own.helper', 'own.helper', 'keyboardShortcuts', false)).status).to.equal(200)
    expect((await load('own.helper')).preferences.keyboardShortcuts).to.equal(false)

    for (const as of ['own.helper', 'own.agent', 'own.admin']) {
      expect((await setPreference(as, 'own.other', 'keyboardShortcuts', false)).status).to.equal(403)
    }
    expect((await load('own.other')).preferences.keyboardShortcuts).to.equal(true)
  })

  it('only accepts known preferences', async function () {
    for (const name of ['__proto__', 'constructor', 'emailNotifications', undefined]) {
      expect((await setPreference('own.helper', 'own.helper', name, { a: 1 })).status).to.equal(400)
    }
  })

  it('refuses pictures for accounts the user may not edit', async function () {
    expect((await upload('own.helper', 'own.other')).status).to.equal(403)
    expect((await upload('own.agent', 'own.admin')).status).to.equal(403)
    expect((await load('own.other')).image).to.equal(undefined)
    expect((await load('own.admin')).image).to.equal(undefined)
  })

  it('accepts the own picture and accounts the user may edit', async function () {
    for (const [as, target] of [['own.helper', 'own.helper'], ['own.agent', 'own.other'], ['own.admin', 'own.agent']]) {
      const res = await upload(as, target)
      expect(res.status).to.equal(200)
      const image = (await load(target)).image
      expect(res.text).to.equal('/uploads/users/' + image)
      expect(fs.existsSync(path.join(uploads, image))).to.equal(true)
    }
  })

  it('ignores the sent names and refuses files that are no image', async function () {
    const res = await upload('own.admin', 'own.other', { username: '/../../../../evil', filename: 'x.html' })
    expect(res.status).to.equal(200)
    expect(res.text).to.match(new RegExp(`^/uploads/users/aProfile_${users['own.other']._id}_[0-9a-f]{8}\\.jpg$`))
    expect((await upload('own.admin', 'own.other', { file: Buffer.from('<script>') })).status).to.equal(400)
  })
})
