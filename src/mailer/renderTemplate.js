const fs = require('fs/promises')
const path = require('path')
const handlebars = require('handlebars')

const TEMPLATE_ROOT = path.resolve(__dirname, 'templates')
const compiled = new Map()

/**
 * Render one of the mail templates in src/mailer/templates.
 * Values are HTML-escaped by Handlebars.
 * @param {string} name template folder, e.g. 'invite'
 * @param {object} data plain object (Handlebars does not read Mongoose getters)
 * @returns {Promise<string>} the HTML of the mail
 */
async function renderTemplate (name, data) {
  if (!compiled.has(name)) {
    const source = await fs.readFile(path.join(TEMPLATE_ROOT, name, 'index.handlebars'), 'utf8')
    compiled.set(name, handlebars.compile(source))
  }
  return compiled.get(name)(data)
}

module.exports = renderTemplate
