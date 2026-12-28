/* globals describe it */
const expect = require('chai').expect
const { simpleParser } = require('mailparser')
const renderTemplate = require('../../src/mailer/renderTemplate')
const { bodyHtml } = require('../../src/mailer/mailCheck')

describe('mail templates and incoming mail', function () {
  it('fills a template and escapes the values', async function () {
    const html = await renderTemplate('ticket-notification', {
      fullname: 'Jörg',
      headline: 'Neues Ticket',
      uid: 1000,
      subject: '<script>x</script>',
      ticketUrl: 'https://example.org/app/tickets/1000'
    })
    expect(html).to.contain('Hallo Jörg,')
    expect(html).to.contain('href="https://example.org/app/tickets/1000"')
    expect(html).to.contain('&lt;script&gt;x&lt;/script&gt;')
    expect(html).to.not.contain('<script>')
  })

  it('renders every template', async function () {
    const user = { fullname: 'Jörg Test', username: 'jtest' }
    for (const name of ['admin-new-user', 'invite', 'password-reset', 'l2auth-reset', 'l2auth-cleared']) {
      const html = await renderTemplate(name, { ...user, user })
      expect(html, name).to.contain('Jörg Test')
      expect(html, name).to.not.contain('{{')
    }
  })

  it('rejects an unknown template', async function () {
    let error
    await renderTemplate('does-not-exist', {}).catch(function (err) { error = err })
    expect(error).to.be.an('error')
  })

  it('takes the body of an HTML mail', function () {
    expect(bodyHtml('<html><head><title>t</title></head><body class="a"><p>Hä <b>x</b></p></body></html>')).to.equal('<p>Hä <b>x</b></p>')
    expect(bodyHtml('<p>nur Text</p>')).to.equal('<p>nur Text</p>')
    expect(bodyHtml(false)).to.equal('')
  })

  it('parses sender, subject and text of a mail', async function () {
    const mail = await simpleParser('From: Test <a@example.org>\r\nSubject: =?utf-8?Q?S=C3=A4ge?=\r\nContent-Type: text/plain; charset=utf-8\r\n\r\nHallo https://example.org')
    expect(mail.headers.get('from').value[0].address).to.equal('a@example.org')
    expect(mail.subject).to.equal('Säge')
    expect(mail.textAsHtml).to.contain('<a href="https://example.org">')
  })
})
