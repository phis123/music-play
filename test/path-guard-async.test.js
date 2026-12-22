'use strict'
const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const realpathSync = typeof fs.realpathSync.native === 'function' ? fs.realpathSync.native : fs.realpathSync
const {
  APP_CODE_DIR,
  authorizeDirAsync,
  resetAuthorizedDirs,
  assertInsideLibrary,
  assertInsideLibraryAsync,
  isInsideLibraryAsync,
  assertSafeWriteTargetAsync,
  assertAudioFileAsync,
  validateDownloadPayloadAsync,
  validateReplaceSourcePayloadAsync,
} = require('../lib/path-guard')

function tmpDir(t, prefix = 'music-play-pathguard-async-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  return dir
}

test('assertInsideLibraryAsync 与 isInsideLibraryAsync：路径穿越、前缀碰撞、正常路径与根本身', async () => {
  const root = path.resolve('/music')
  await assert.rejects(
    () => assertInsideLibraryAsync(path.join(root, '..', 'secret.txt'), root),
    (err) => err && err.code === 'PATH_OUTSIDE_LIBRARY'
  )
  await assert.rejects(
    () => assertInsideLibraryAsync(path.join(root, 'sub', '..', '..', 'secret.txt'), root),
    (err) => err && err.code === 'PATH_OUTSIDE_LIBRARY'
  )
  await assert.rejects(
    () => assertInsideLibraryAsync(root + '2/song.mp3', root),
    (err) => err && err.code === 'PATH_OUTSIDE_LIBRARY'
  )
  await assert.rejects(
    () => assertInsideLibraryAsync('', root),
    (err) => err && err.code === 'PATH_OUTSIDE_LIBRARY'
  )

  const okFile = await assertInsideLibraryAsync(path.join(root, 'sub', 'song.mp3'), root)
  assert.equal(okFile, assertInsideLibrary(path.join(root, 'sub', 'song.mp3'), root))
  const okRoot = await assertInsideLibraryAsync(root, root)
  assert.equal(okRoot, assertInsideLibrary(root, root))

  assert.equal(await isInsideLibraryAsync(path.join(root, 'song.mp3'), root), true)
  assert.equal(await isInsideLibraryAsync(path.join(root, '..', 'evil.mp3'), root), false)
})

test('assertInsideLibraryAsync：拒绝 APP_CODE_DIR（即使父目录已授权）与 allowUserData 校验', async (t) => {
  const parentOfApp = path.dirname(APP_CODE_DIR)
  resetAuthorizedDirs()
  await authorizeDirAsync(parentOfApp)

  await assert.rejects(
    () => assertInsideLibraryAsync(path.join(APP_CODE_DIR, 'main.js'), parentOfApp),
    (err) => err && err.code === 'PATH_OUTSIDE_LIBRARY'
  )
  await assert.rejects(
    () => assertInsideLibraryAsync(APP_CODE_DIR),
    (err) => err && err.code === 'PATH_OUTSIDE_LIBRARY'
  )

  const userData = tmpDir(t, 'music-play-userdata-')
  const cacheFile = path.join(userData, 'cache.json')
  resetAuthorizedDirs()
  await assert.rejects(
    () => assertInsideLibraryAsync(cacheFile),
    (err) => err && err.code === 'PATH_OUTSIDE_LIBRARY'
  )
  const allowed = await assertInsideLibraryAsync(cacheFile, { allowUserData: true, userDataDir: userData })
  assert.equal(allowed, assertInsideLibrary(cacheFile, { allowUserData: true, userDataDir: userData }))
})

test('assertInsideLibraryAsync：符号链接逃逸被拒绝', async (t) => {
  const base = tmpDir(t)
  const libDir = path.join(base, 'music')
  const outsideDir = path.join(base, 'outside')
  fs.mkdirSync(libDir, { recursive: true })
  fs.mkdirSync(outsideDir, { recursive: true })
  const secretFile = path.join(outsideDir, 'secret.mp3')
  fs.writeFileSync(secretFile, 'x')
  const linkPath = path.join(libDir, 'link.mp3')

  try {
    fs.symlinkSync(secretFile, linkPath)
    await assert.rejects(
      () => assertInsideLibraryAsync(linkPath, libDir),
      (err) => err && err.code === 'PATH_OUTSIDE_LIBRARY'
    )
    assert.equal(await isInsideLibraryAsync(linkPath, libDir), false)
  } catch (e) {
    if (e && (e.code === 'EPERM' || e.code === 'ENOSYS')) {
      await assert.rejects(
        () => assertInsideLibraryAsync(secretFile, libDir),
        (err) => err && err.code === 'PATH_OUTSIDE_LIBRARY'
      )
    } else {
      throw e
    }
  }
})

test('assertSafeWriteTargetAsync：允许尚未存在的库内文件，拒绝符号链接（含断链）与目录', async (t) => {
  const base = tmpDir(t)
  const libDir = path.join(base, 'music')
  const outsideDir = path.join(base, 'outside')
  const subDir = path.join(libDir, 'folder')
  fs.mkdirSync(subDir, { recursive: true })
  fs.mkdirSync(outsideDir, { recursive: true })

  const normalLrc = path.join(libDir, 'song.lrc')
  const checked = await assertSafeWriteTargetAsync(normalLrc, libDir)
  assert.ok(checked.endsWith('song.lrc'))

  await assert.rejects(
    () => assertSafeWriteTargetAsync(subDir, libDir),
    (err) => err && err.code === 'PATH_OUTSIDE_LIBRARY'
  )
  await assert.rejects(
    () => assertSafeWriteTargetAsync('', libDir),
    (err) => err && err.code === 'PATH_OUTSIDE_LIBRARY'
  )

  const danglingTarget = path.join(outsideDir, 'nonexistent.lrc')
  const symlinkLrc = path.join(libDir, 'evil.lrc')
  try {
    fs.symlinkSync(danglingTarget, symlinkLrc)
    await assert.rejects(
      () => assertSafeWriteTargetAsync(symlinkLrc, libDir),
      (err) => err && err.code === 'PATH_OUTSIDE_LIBRARY'
    )
  } catch (e) {
    if (e && (e.code === 'EPERM' || e.code === 'ENOSYS')) {
      await assert.rejects(
        () => assertSafeWriteTargetAsync(danglingTarget, libDir),
        (err) => err && err.code === 'PATH_OUTSIDE_LIBRARY'
      )
    } else {
      throw e
    }
  }
})

test('assertAudioFileAsync：仅允许库内常规音频文件，拒绝非音频扩展名、目录与不存在文件', async (t) => {
  const dir = tmpDir(t)
  resetAuthorizedDirs()
  await authorizeDirAsync(dir)

  const audioFile = path.join(dir, 'track.flac')
  const jsFile = path.join(dir, 'preload.js')
  const subDir = path.join(dir, 'folder.mp3')
  const missingMp3 = path.join(dir, 'missing.mp3')
  fs.writeFileSync(audioFile, 'fake-flac')
  fs.writeFileSync(jsFile, 'console.log(1)')
  fs.mkdirSync(subDir)

  assert.equal(await assertAudioFileAsync(audioFile), realpathSync(audioFile))
  await assert.rejects(
    () => assertAudioFileAsync(jsFile),
    (err) => err && err.code === 'PATH_OUTSIDE_LIBRARY'
  )
  await assert.rejects(
    () => assertAudioFileAsync(subDir),
    (err) => err && err.code === 'PATH_OUTSIDE_LIBRARY'
  )
  await assert.rejects(
    () => assertAudioFileAsync(dir),
    (err) => err && err.code === 'PATH_OUTSIDE_LIBRARY'
  )
  await assert.rejects(
    () => assertAudioFileAsync(missingMp3),
    (err) => err && err.code === 'PATH_OUTSIDE_LIBRARY'
  )
  const allowMissing = await assertAudioFileAsync(missingMp3, {}, { mustExist: false })
  assert.ok(allowMissing.endsWith('missing.mp3'))
})

test('validateDownloadPayloadAsync 与 validateReplaceSourcePayloadAsync：与同步版校验语义完全一致', async (t) => {
  const dir = tmpDir(t)
  resetAuthorizedDirs()
  await authorizeDirAsync(dir)

  const audioFile = path.join(dir, 'song.mp3')
  const jsFile = path.join(dir, 'evil.js')
  fs.writeFileSync(audioFile, 'mp3')
  fs.writeFileSync(jsFile, 'js')

  await assert.rejects(
    () => validateDownloadPayloadAsync(null, dir),
    (err) => err && err.code === 'INVALID_PAYLOAD'
  )
  const clean = await validateDownloadPayloadAsync({
    voice: { mainTrackId: 1 },
    song: { name: 's' },
    extra: 'drop',
  }, dir)
  assert.equal('overwritePath' in clean, false)
  assert.equal('targetPath' in clean, false)
  assert.equal('extra' in clean, false)
  assert.equal(clean.dir, realpathSync(dir))

  await assert.rejects(
    () => validateDownloadPayloadAsync({ voice: { mainTrackId: 1 }, overwritePath: audioFile }, dir),
    (err) => err && err.code === 'PATH_OUTSIDE_LIBRARY'
  )
  await assert.rejects(
    () => validateDownloadPayloadAsync({ voice: { mainTrackId: 1 }, targetPath: '/etc/passwd' }, dir),
    (err) => err && err.code === 'PATH_OUTSIDE_LIBRARY'
  )

  await assert.rejects(
    () => validateReplaceSourcePayloadAsync(null, dir),
    (err) => err && err.code === 'INVALID_PAYLOAD'
  )
  await assert.rejects(
    () => validateReplaceSourcePayloadAsync({
      voice: { mainTrackId: 1 },
      targetPath: audioFile,
      overwritePath: path.join(dir, 'other.mp3'),
    }, dir),
    (err) => err && err.code === 'PATH_OUTSIDE_LIBRARY'
  )
  await assert.rejects(
    () => validateReplaceSourcePayloadAsync({ voice: { mainTrackId: 1 }, targetPath: jsFile }, dir),
    (err) => err && err.code === 'PATH_OUTSIDE_LIBRARY'
  )

  const ok = await validateReplaceSourcePayloadAsync({
    voice: { mainTrackId: 1 },
    song: { name: 's' },
    overwritePath: audioFile,
  }, dir)
  assert.equal(ok.targetPath, realpathSync(audioFile))
  assert.equal(ok.dir, realpathSync(dir))
})
