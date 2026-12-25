/** What 0.4.167 itself stored for four synthetic accounts: a cap with project roles, 24 sessions with a reserve
 * for one priority thread, a personal reserve closed for everyone else, and a reserve without a cap of its own.
 * One chat has begun on the first. */
export const RELEASED_STATE:Record<string,unknown>={
 "native-agy-sessions-v1": {
  "managed": true,
  "executors": [
   {
    "id": "executor-one",
    "accountId": "account-one",
    "hostId": "host-one",
    "callerIds": [
     "host-one"
    ],
    "catalogCallerIds": [],
    "projectIds": [
     "project-one"
    ],
    "autopilotAllowed": true,
    "enabled": true,
    "projects": {
     "onlySelected": true,
     "rules": [
      {
       "projectId": "project-one",
       "role": "primary"
      },
      {
       "projectId": "project-two",
       "role": "reserve"
      }
     ]
    }
   },
   {
    "id": "executor-two",
    "accountId": "account-two",
    "hostId": "host-one",
    "callerIds": [
     "host-one"
    ],
    "catalogCallerIds": [],
    "projectIds": [
     "project-one"
    ],
    "autopilotAllowed": false,
    "enabled": true
   },
   {
    "id": "executor-three",
    "accountId": "account-three",
    "hostId": "host-one",
    "callerIds": [
     "host-one"
    ],
    "catalogCallerIds": [],
    "projectIds": [
     "project-one"
    ],
    "autopilotAllowed": true,
    "enabled": true
   },
   {
    "id": "executor-four",
    "accountId": "account-four",
    "hostId": "host-one",
    "callerIds": [
     "host-one"
    ],
    "catalogCallerIds": [],
    "projectIds": [
     "project-one"
    ],
    "autopilotAllowed": true,
    "enabled": true
   }
  ],
  "leases": [],
  "events": [
   {
    "at": 1767787200000,
    "event": "queued",
    "executorId": "executor-one",
    "accountId": "account-one",
    "hostId": "host-one",
    "projectId": "project-one"
   },
   {
    "at": 1767787200000,
    "event": "active",
    "executorId": "executor-one",
    "accountId": "account-one",
    "hostId": "host-one",
    "projectId": "project-one"
   },
   {
    "at": 1767787200000,
    "event": "released",
    "executorId": "executor-one",
    "accountId": "account-one",
    "hostId": "host-one",
    "projectId": "project-one"
   }
  ],
  "preferredExecutors": {},
  "accountRouting": {
   "account-one": {
    "role": "primary",
    "priority": 2,
    "label": "Fixture one"
   },
   "account-two": {
    "role": "primary",
    "priority": 1
   },
   "account-three": {
    "role": "reserve",
    "priority": 3
   },
   "account-four": {
    "role": "reserve",
    "priority": 4
   }
  },
  "accountConcurrency": {
   "account-two": 16
  }
 },
 "native-agy-caps-v1": {
  "caps": {
   "account-one": {
    "early": 0.4,
    "late": 0.8
   },
   "account-three": {
    "early": 0,
    "late": 0
   }
  }
 },
 "native-agy-slots-v1": {
  "capacity": {
   "account-two": 24
  },
  "reserve": {
   "account-two": {
    "reservedSlots": 2,
    "priorityThreadIds": [
     "thread-priority"
    ]
   }
  }
 },
 "native-agy-management-audit-v1": {
  "entries": [
   {
    "at": 1767787200000,
    "action": "priority-reserve-update",
    "origin": "bb-client",
    "accountId": "account-two",
    "reservedSlots": {
     "from": 0,
     "to": 2
    },
    "added": [
     "thread-priority"
    ],
    "removed": []
   }
  ]
 },
 "native-agy-thread-home:thread-begun": {
  "hostId": "host-one",
  "projectId": "project-one",
  "executorId": "executor-one",
  "accountId": "account-one",
  "at": 1767787200000
 },
 "native-agy-thread-accounts-v1": {
  "entries": [
   {
    "hostId": "host-one",
    "projectId": "project-one",
    "threadId": "thread-begun",
    "accountId": "account-one",
    "at": 1767787200000
   }
  ]
 }
};
