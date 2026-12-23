#if DEBUG && targetEnvironment(simulator)
/// Isolated transcript fixture: never sends mail, opens a live account or changes a real session.
enum PreviewAliveEvents {
  static let messages = [
    #"{"role":"user","content":"Keep my normal blue human bubble."}"#,
    #"{"role":"user","content":"Mail delivery for Leo.","axoOrigin":{"kind":"mcpfs_event","server":"clankmail","eventName":"mail.received","eventId":"mail-1","display":{"title":"You got mail!","detail":"leo@clank.im","icon":"mail","url":"https://clank.im/mail/example"},"payload":{"address":"leo@clank.im","count":1}}}"#,
    #"{"role":"user","content":"Please review the release.","axoOrigin":{"kind":"agent","sender":{"id":"host:coordinator","name":"Axo Coordinator","emoji":"🧭"}}}"#,
    #"{"role":"user","content":"Ready for review.","axoOrigin":{"kind":"supervision","event":"completed","workerName":"SEP-3415 Alignment"}}"#,
    #"{"role":"user","content":"Check the deployment.","axoOrigin":{"kind":"timer","label":"Deployment"}}"#,
    #"{"role":"user","content":"The build is available.","axoOrigin":{"kind":"mcpfs_event","server":"linear","eventName":"issue.updated","display":{"title":"Build ready","icon":"🎉"}}}"#,
    #"{"role":"assistant","content":"Event turns are kept distinct from the human message."}"#,
  ]
}
#endif
