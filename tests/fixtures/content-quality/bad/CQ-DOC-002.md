# Guide

Retry policy: clients must back off exponentially after each failed
attempt and must stop after five tries so the server can recover
cleanly during an outage window.
