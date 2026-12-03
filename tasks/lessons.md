# Lessons

- **A failing browser check after a save: suspect the test's wait before the product.** A toast stays up 3.5 s,
  so `toast()` is satisfied by the toast of the save before; Save is also disabled while a save is pending. Wait
  on a state that only the finished save produces (here: "Undo changes" goes away), and assert every effect of
  the save (the Secret and the policy), not just the first one written.
- **Don't debug one step by rerunning the whole 2½-minute smoke.** Read the result first: an end state that the
  code cannot produce from the assumed form (no rules left after removing one of two) means the assumed form is
  wrong. Make failing checks print what they saw, so one run is enough.
- **A list in the CRD means test the list.** A feature that maps "each rule" to something needs a test with
  several rules and several destinations, including two that collide.
