// Seconds after it starts, Chromium tries to sign in to Windows with a blank password, to
// learn whether the account has one. Windows counts each try as a wrong password. A new
// profile repeats it every time, so ten launches in ten minutes would lock the account.
// Chromium skips the check when its profile says the password hasn't changed since.
import fs from 'node:fs'
import {join} from 'node:path'

const state=JSON.stringify({password_manager:{os_password_blank:false,os_password_last_changed:'9000000000000000000'}})
const make=fs.promises.mkdtemp
// Playwright creates the profile folder itself, right before it starts Chromium.
fs.promises.mkdtemp=async function(prefix,...rest){
  const dir=await make.call(this,prefix,...rest)
  if(/playwright_chromiumdev_profile-$/.test(String(prefix)))await fs.promises.writeFile(join(dir,'Local State'),state)
  return dir
}
