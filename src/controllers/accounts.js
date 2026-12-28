/*
 *       .                             .o8                     oooo
 *    .o8                             "888                     `888
 *  .o888oo oooo d8b oooo  oooo   .oooo888   .ooooo.   .oooo.o  888  oooo
 *    888   `888""8P `888  `888  d88' `888  d88' `88b d88(  "8  888 .8P'
 *    888    888      888   888  888   888  888ooo888 `"Y88b.   888888.
 *    888 .  888      888   888  888   888  888    .o o.  )88b  888 `88b.
 *    "888" d888b     `V88V"V8P' `Y8bod88P" `Y8bod8P' 8""888P' o888o o888o
 *  ========================================================================
 *  Author:     Chris Brame
 *  Updated:    1/20/19 4:43 PM
 *  Copyright (c) 2014-2019. All rights reserved.
 */

const winston = require('../logger')
const userSchema = require('../models/user')
const permissions = require('../permissions')
const emitter = require('../emitter')
const xss = require('xss')

const accountsController = {}

accountsController.content = {}

function handleError (res, err) {
  if (err) {
    return res.render('error', {
      layout: false,
      error: err,
      message: err.message
    })
  }
}

accountsController.signup = async function (req, res) {
  const marked = require('marked')
  const settings = require('../models/setting')

  try {
    const setting = await settings.getSettingByName('allowUserRegistration:enable')
    if (setting && setting.value === true) {
      const privacyPolicy = await settings.getSettingByName('legal:privacypolicy')

      const content = {}
      content.title = 'Konto erstellen'
      content.layout = false
      content.data = {}

      if (privacyPolicy === null || privacyPolicy.value === undefined) {
        content.data.privacyPolicy = 'No Privacy Policy has been set.'
      } else {
        content.data.privacyPolicy = xss(marked.parse(privacyPolicy.value))
      }

      return res.render('pub_signup', content)
    } else {
      return res.redirect('/')
    }
  } catch (err) {
    return handleError(res, err)
  }
}

accountsController.get = function (req, res) {
  const user = req.user
  if (user === undefined || !permissions.canThis(user.role, 'accounts:view')) {
    return res.redirect('/')
  }

  const content = {}
  content.title = 'Benutzer'
  content.nav = 'accounts'

  content.data = {}
  content.data.user = req.user
  content.data.common = req.viewdata

  return res.render('accounts', content)
}

accountsController.getCustomers = function (req, res) {
  const user = req.user
  if (user === undefined || !permissions.canThis(user.role, 'accounts:view')) {
    return res.redirect('/')
  }

  const content = {}
  content.title = 'Helfer'
  content.nav = 'accounts'
  content.subnav = 'accounts-customers'

  content.data = {}
  content.data.user = user
  content.data.common = req.viewdata
  content.data.view = 'customers'

  return res.render('accounts', content)
}

accountsController.getAgents = function (req, res) {
  const user = req.user
  if (user === undefined || !permissions.canThis(user.role, 'accounts:view')) {
    return res.redirect('/')
  }

  const content = {}
  content.title = 'Bearbeiter'
  content.nav = 'accounts'
  content.subnav = 'accounts-agents'

  content.data = {}
  content.data.user = user
  content.data.common = req.viewdata
  content.data.view = 'agents'

  return res.render('accounts', content)
}

accountsController.getAdmins = function (req, res) {
  const user = req.user
  if (user === undefined || !permissions.canThis(user.role, 'accounts:view')) {
    return res.redirect('/')
  }

  const content = {}
  content.title = 'Administratoren'
  content.nav = 'accounts'
  content.subnav = 'accounts-admins'

  content.data = {}
  content.data.user = user
  content.data.common = req.viewdata
  content.data.view = 'admins'

  return res.render('accounts', content)
}

accountsController.profile = async function (req, res) {
  const user = req.user
  const backUrl = req.header('Referer') || '/'
  if (user === undefined) {
    req.flash('message', 'Permission Denied.')
    winston.warn('Undefined User - /Profile')
    return res.redirect(backUrl)
  }

  const content = {}
  content.title = 'Profil'
  content.nav = 'profile'

  content.data = {}
  content.data.user = req.user
  content.data.common = req.viewdata
  content.data.host = req.hostname
  content.data.account = {}

  try {
    const account = await userSchema.findOne({ _id: req.user._id }, '+accessToken +tOTPKey')
    content.data.account = account
    res.render('subviews/profile', content)
  } catch (err) {
    winston.warn(err)
    return res.redirect(backUrl)
  }
}

accountsController.uploadImage = function (req, res) {
  const fs = require('fs')
  const path = require('path')
  const Busboy = require('busboy')
  const busboy = Busboy({
    headers: req.headers,
    limits: {
      files: 1,
      fileSize: 1024 * 1024 * 3 // 3mb limit
    }
  })

  const allowedExts = ['.png', '.jpg', '.jpeg', '.gif']

  const object = {}
  let error

  busboy.on('field', function (fieldname, val) {
    if (fieldname === '_id') object._id = val
    if (fieldname === 'username') object.username = val
  })

  busboy.on('file', function (name, file, info) {
    const filename = info.filename
    const mimetype = info.mimeType
    const ext = path.extname(filename)

    if (!allowedExts.includes(ext)) {
      error = {
        status: 400,
        message: 'Invalid File Type'
      }

      return file.resume()
    }

    const savePath = path.join(__dirname, '../../public/uploads/users')
    if (!fs.existsSync(savePath)) fs.mkdirSync(savePath)

    object.filename = 'aProfile_' + object.username + path.extname(filename)
    object.filename = object.filename.replace('/', '').replace('..', '')
    object.filePath = path.join(savePath, object.filename)
    object.mimetype = mimetype

    file.on('limit', function () {
      error = {
        status: 400,
        message: 'File too large'
      }

      return file.resume()
    })

    file.pipe(fs.createWriteStream(object.filePath))
  })

  busboy.once('finish', async function () {
    if (error) {
      winston.warn(error)
      return res.status(error.status || 500).send(error.message)
    }

    if (
      object._id === undefined ||
      object.username === undefined ||
      object.filePath === undefined ||
      object.filename === undefined
    ) {
      return res.status(400).send('Invalid Form Data')
    }

    // Everything Checks out lets make sure the file exists and then add it to the attachments array
    if (!fs.existsSync(object.filePath)) return res.status(400).send('File Failed to Save to Disk')
    if (path.extname(object.filename) === '.jpg' || path.extname(object.filename) === '.jpeg') {
      require('../helpers/utils').stripExifData(object.filePath)
    }

    try {
      const user = await userSchema.getUser(object._id)
      user.image = object.filename
      await user.save()

      emitter.emit('trudesk:profileImageUpdate', {
        userid: user._id,
        img: user.image
      })

      return res.status(200).send('/uploads/users/' + object.filename)
    } catch (err) {
      return handleError(res, err)
    }
  })

  req.pipe(busboy)
}

module.exports = accountsController
