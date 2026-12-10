/*
 *       .                             .o8                     oooo
 *    .o8                             "888                     `888
 *  .o888oo oooo d8b oooo  oooo   .oooo888   .ooooo.   .oooo.o  888  oooo
 *    888   `888""8P `888  `888  d88' `888  d88' `88b d88(  "8  888 .8P'
 *    888    888      888   888  888   888  888ooo888 `"Y88b.   888888.
 *    888 .  888      888   888  888   888  888    .o o.  )88b  888 `88b.
 *    "888" d888b     `V88V"V8P' `Y8bod88P" `Y8bod8P' 8""888P' o888o o888o
 *  ========================================================================
 */

const mongoose = require('mongoose')

const COLLECTION = 'grouptransferrequests'

const STATUSES = ['pending', 'approved', 'denied', 'withdrawn']

/**
 * Group transfer request (#group-transfer-approval).
 *
 * A non-admin who moves a ticket into a group they are not a member of does
 * not move it directly: the move is parked as a request that an agent/admin
 * member of the target group approves or denies. At most one request per
 * ticket may be pending (partial unique index below).
 */
const groupTransferRequestSchema = mongoose.Schema(
  {
    ticket: { type: mongoose.Schema.Types.ObjectId, ref: 'tickets', required: true, index: true },
    fromGroup: { type: mongoose.Schema.Types.ObjectId, ref: 'groups', required: true },
    toGroup: { type: mongoose.Schema.Types.ObjectId, ref: 'groups', required: true, index: true },
    requestedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'accounts', required: true, index: true },
    reason: { type: String, required: true },
    status: { type: String, enum: STATUSES, default: 'pending', index: true },
    decidedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'accounts' },
    decidedAt: { type: Date },
    decisionComment: { type: String },
    newAssignee: { type: mongoose.Schema.Types.ObjectId, ref: 'accounts' },
    lastRemindedAt: { type: Date }
  },
  { timestamps: true }
)

groupTransferRequestSchema.index(
  { ticket: 1 },
  { unique: true, partialFilterExpression: { status: 'pending' }, name: 'ticket_pending_unique' }
)

const POPULATE = [
  { path: 'ticket', select: '_id uid subject group status deleted' },
  { path: 'fromGroup', select: '_id name' },
  { path: 'toGroup', select: '_id name' },
  { path: 'requestedBy', select: '_id username fullname email image title' },
  { path: 'decidedBy', select: '_id username fullname email image title' },
  { path: 'newAssignee', select: '_id username fullname email image title' }
]

groupTransferRequestSchema.statics.POPULATE = POPULATE
groupTransferRequestSchema.statics.STATUSES = STATUSES

groupTransferRequestSchema.statics.getPendingForTicket = async function (ticketId) {
  return this.model(COLLECTION)
    .findOne({ ticket: ticketId, status: 'pending' })
    .populate(POPULATE)
    .exec()
}

groupTransferRequestSchema.statics.getPreviousDenials = async function (ticketId, toGroupId) {
  return this.model(COLLECTION)
    .find({ ticket: ticketId, toGroup: toGroupId, status: 'denied' })
    .sort({ decidedAt: -1 })
    .populate({ path: 'decidedBy', select: '_id username fullname' })
    .populate({ path: 'requestedBy', select: '_id username fullname' })
    .exec()
}

module.exports = mongoose.model(COLLECTION, groupTransferRequestSchema)
