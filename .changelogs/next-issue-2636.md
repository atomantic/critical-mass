## API cleanup
- A Sentinel or Arbitrage settings save whose alert state could not be written now shows as saved, with a warning, instead of as a failed save. Both dashboards show the saved settings the server returns.
- Sentinel and Arbitrage settings are read and merged by the same shared code as the notification and backup settings. A hand-edited Sentinel feed, keyword or Arbitrage quote currency that is not valid is skipped with a log warning, and the rest of that list is kept instead of the whole list resetting to its defaults.
