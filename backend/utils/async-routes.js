/**
 * Express 4 does not catch a rejected promise from an async route handler.
 * Without this, a missed try/catch leaves the request hanging and raises an
 * unhandled rejection. Wrapping the verb methods sends those errors to the
 * normal Express error handler instead. Load before any router is created.
 */
const express = require('express');

const VERBS = ['get', 'post', 'put', 'patch', 'delete', 'all'];
const WRAPPED = Symbol('cabinetPmAsyncWrapped');

function wrapHandler(fn) {
  // Error handlers (4 args), sub-routers, and mounted apps pass through unchanged.
  if (typeof fn !== 'function' || fn.length >= 4 || fn.handle || fn[WRAPPED]) return fn;
  const wrapped = function asyncRouteHandler(req, res, next) {
    try {
      const result = fn.call(this, req, res, next);
      if (result && typeof result.then === 'function') {
        result.then(undefined, next);
      }
      return result;
    } catch (err) {
      return next(err);
    }
  };
  wrapped[WRAPPED] = true;
  return wrapped;
}

function wrapArgs(args) {
  return args.map((arg) => {
    if (Array.isArray(arg)) return arg.map(wrapHandler);
    return wrapHandler(arg);
  });
}

function patch(target) {
  if (!target || target[WRAPPED]) return;
  for (const verb of VERBS) {
    const original = target[verb];
    if (typeof original !== 'function') continue;
    target[verb] = function patchedVerb(...args) {
      // app.get('setting') is a settings getter, not a route.
      if (verb === 'get' && args.length === 1 && typeof args[0] === 'string') {
        return original.apply(this, args);
      }
      return original.apply(this, wrapArgs(args));
    };
  }
  target[WRAPPED] = true;
}

patch(express.Router);
patch(express.application);

module.exports = { wrapHandler };
