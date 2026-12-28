const path = require('path')
const fs = require('fs-extra')
const winston = require('../logger')

const SAVE_PATH = path.join(__dirname, '../../public/uploads/users')

/**
 * Re-encodes an uploaded picture and makes it the account's profile image.
 * The file name is built on the server, nothing from the request ends up in it.
 * @param {Object} user User document the picture is for
 * @param {Buffer} upload Uploaded file
 * @returns {Promise<String>} New file name below /uploads/users
 * @throws {Error} with `status` 400 if the upload is not an image
 */
async function saveProfileImage (user, upload) {
  let buffer
  try {
    buffer = await require('sharp')(upload, { failOn: 'none' })
      .rotate() // honour EXIF orientation
      .resize({ width: 512, height: 512, fit: 'cover', position: 'centre' })
      .jpeg({ quality: 85, mozjpeg: true })
      .toBuffer()
  } catch (err) {
    winston.warn('Profile image resize failed: ' + err.message)
    const invalid = new Error('Invalid image')
    invalid.status = 400
    throw invalid
  }

  await fs.ensureDir(SAVE_PATH)
  const Chance = require('chance')
  const newName = 'aProfile_' + user._id + '_' + new Chance().hash({ length: 8 }) + '.jpg'
  await fs.writeFile(path.join(SAVE_PATH, newName), buffer)

  const oldImage = user.image
  user.image = newName
  await user.save()

  // Best-effort cleanup of the previous uploaded picture.
  if (oldImage && oldImage !== newName && oldImage.startsWith('aProfile_') && path.basename(oldImage) === oldImage) {
    await fs.remove(path.join(SAVE_PATH, oldImage)).catch(() => {})
  }

  try {
    require('../emitter').emit('trudesk:profileImageUpdate', { userid: user._id, img: newName })
  } catch (_e) {}

  return newName
}

module.exports = saveProfileImage
