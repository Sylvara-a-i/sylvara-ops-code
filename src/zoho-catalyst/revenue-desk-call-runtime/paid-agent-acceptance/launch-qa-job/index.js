'use strict';

const { createReadJob } = require('./read-job');
const { createTaskJob } = require('./task-job');

const initialize = context => require('zcatalyst-sdk-node').initialize(context);
const readJob = createReadJob(process.env, initialize);
const taskJob = createTaskJob(process.env, initialize);

module.exports = function launchQaJob(job, context) {
  return job.getAllJobParams()?.mode === 'synthetic_task_replay' ? taskJob(job, context) : readJob(job, context);
};
