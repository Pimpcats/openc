#!/bin/bash
# start-sms-gateway.sh — launch the SMS gateway with env loaded.
# Used directly and by the watchdog/cron auto-restart guard.
set -a
. /root/.sms-gateway.env
set +a
nohup node /root/pocketexec-platform/scripts/sms-gateway.js >> /var/log/sms-gateway.log 2>&1 &
