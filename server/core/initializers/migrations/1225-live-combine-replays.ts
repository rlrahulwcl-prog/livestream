import * as Sequelize from 'sequelize'

async function up (utils: {
  transaction: Sequelize.Transaction
  queryInterface: Sequelize.QueryInterface
  sequelize: Sequelize.Sequelize
}): Promise<void> {
  const { transaction } = utils

  await utils.queryInterface.addColumn('videoLive', 'combineReplays', {
    type: Sequelize.BOOLEAN,
    allowNull: false,
    defaultValue: false
  }, { transaction })

  await utils.queryInterface.addColumn('videoLiveSession', 'pendingReplayDirectory', {
    type: Sequelize.STRING,
    allowNull: true,
    defaultValue: null
  }, { transaction })

  await utils.queryInterface.addColumn('videoLiveSession', 'combineRequestedAt', {
    type: Sequelize.DATE,
    allowNull: true,
    defaultValue: null
  }, { transaction })

  // Not unique anymore: multiple sessions can have the same replay
  await utils.sequelize.query(`DROP INDEX IF EXISTS "video_live_session_replay_video_id"`, { transaction })
  await utils.sequelize.query(
    `CREATE INDEX "video_live_session_replay_video_id" ON "videoLiveSession" ("replayVideoId")`,
    { transaction }
  )
}

function down () {
  throw new Error('Not implemented.')
}

export {
  down,
  up
}
