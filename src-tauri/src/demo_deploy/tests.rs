use super::*;

fn target(player: &str, generation: u64) -> Target {
    Target::Simulator {
        match_epoch: 7,
        player: player.into(),
        generation,
    }
}

fn artifact(commit: char, payload: &[u8]) -> (tempfile::TempDir, Artifact) {
    let source = tempfile::tempdir().unwrap();
    fs::create_dir(source.path().join("bin")).unwrap();
    fs::write(source.path().join("bin/brain"), payload).unwrap();
    let artifact = Artifact::scan(
        source.path().into(),
        std::iter::repeat_n(commit, 40).collect(),
        Platform::Sim,
        "0".repeat(64),
    )
    .unwrap();
    (source, artifact)
}

#[test]
fn previous_version_survives_bad_source_and_is_rollback_target() {
    let state_root = tempfile::tempdir().unwrap();
    let (_old, old) = artifact('a', b"old");
    let (fresh, new) = artifact('b', b"new");
    let deploy = DemoDeploy::new(state_root.path().into());
    let selected = target("blue-1", 1);
    let status = deploy.install_local(&selected, None, &old).unwrap();
    assert_eq!(status.current.as_ref(), Some(&old.version()));
    assert!(deploy.install_local(&selected, None, &new).is_err());
    fs::write(fresh.path().join("bin/brain"), b"bad").unwrap();
    assert!(
        deploy
            .install_local(&selected, Some(old.id()), &new)
            .is_err()
    );
    assert_eq!(deploy.status_local(&selected).unwrap(), status);
    fs::write(fresh.path().join("bin/brain"), b"new").unwrap();
    let status = deploy
        .install_local(&selected, Some(old.id()), &new)
        .unwrap();
    assert_eq!(status.previous.as_ref(), Some(&old.version()));
    let old_path = deploy.version_path_local(&selected, old.id()).unwrap();
    assert_eq!(fs::read(old_path.join("bin/brain")).unwrap(), b"old");
    let rolled = deploy.rollback_local(&selected, new.id()).unwrap();
    assert_eq!(rolled.current.as_ref(), Some(&old.version()));
    assert_eq!(rolled.previous.as_ref(), Some(&new.version()));
}

#[test]
fn generations_and_other_players_cannot_inherit_an_install() {
    let state_root = tempfile::tempdir().unwrap();
    let (_source, artifact) = artifact('a', b"demo");
    let deploy = DemoDeploy::new(state_root.path().into());
    deploy
        .install_local(&target("blue-1", 1), None, &artifact)
        .unwrap();
    for other in [target("blue-1", 2), target("red-1", 1)] {
        assert_eq!(deploy.status_local(&other).unwrap(), Versions::default());
        assert!(deploy.version_path_local(&other, artifact.id()).is_err());
    }
    assert!(
        deploy
            .install_local(&target("../../escape", 1), None, &artifact)
            .is_err()
    );
}

#[test]
fn batch_keeps_one_outcome_per_player_and_rejects_duplicate_targets() {
    let state_root = tempfile::tempdir().unwrap();
    let (_old, old) = artifact('a', b"old");
    let (_new, new) = artifact('b', b"new");
    let deploy = DemoDeploy::new(state_root.path().into());
    let a = target("blue-1", 1);
    let b = target("red-1", 1);
    deploy.install_local(&a, None, &old).unwrap();
    let requests = vec![
        LocalRequest {
            target: a.clone(),
            expected_current: None,
        },
        LocalRequest {
            target: b.clone(),
            expected_current: None,
        },
    ];
    let outcomes = deploy.install_local_batch(&new, requests).unwrap();
    assert_eq!(outcomes[0].target, a);
    assert!(outcomes[0].result.is_err());
    assert_eq!(outcomes[1].target, b);
    assert_eq!(
        outcomes[1].result.as_ref().unwrap().current.as_ref(),
        Some(&new.version())
    );
    let duplicate = (0..2)
        .map(|_| LocalRequest {
            target: b.clone(),
            expected_current: None,
        })
        .collect();
    assert!(deploy.install_local_batch(&new, duplicate).is_err());
}

#[test]
fn local_staging_never_consumes_the_source_symlink_or_lfs_pointer() {
    let (source, built) = artifact('a', b"demo");
    fs::write(
        source.path().join("pending-model"),
        b"version https://git-lfs.github.com/spec/v1\noid sha256:not-downloaded\n",
    )
    .unwrap();
    assert!(
        Artifact::scan(
            source.path().into(),
            built.version().commit,
            Platform::Sim,
            "0".repeat(64)
        )
        .is_err()
    );

    #[cfg(unix)]
    {
        fs::remove_file(source.path().join("pending-model")).unwrap();
        fs::remove_file(source.path().join("bin/brain")).unwrap();
        std::os::unix::fs::symlink("/dev/null", source.path().join("bin/brain")).unwrap();
        assert!(
            Artifact::scan(
                source.path().into(),
                old_commit(),
                Platform::Sim,
                "0".repeat(64)
            )
            .is_err()
        );
    }
}

fn old_commit() -> String {
    "a".repeat(40)
}

#[test]
fn separate_deploy_instances_cannot_activate_same_target_simultaneously() {
    let state_root = tempfile::tempdir().unwrap();
    let (_source, artifact) = artifact('a', b"demo");
    let deploy = DemoDeploy::new(state_root.path().into());
    let other_instance = DemoDeploy::new(state_root.path().into());
    let selected = target("blue-1", 1);
    let store = deploy.store(&selected).unwrap();
    checked_dir(&store).unwrap();
    let lock = lock_directory(&store).unwrap();
    assert!(
        other_instance
            .install_local(&selected, None, &artifact)
            .is_err()
    );
    drop(lock);
    assert!(
        other_instance
            .install_local(&selected, None, &artifact)
            .is_ok()
    );
}

#[test]
fn rollback_verifies_all_immutable_files_and_does_not_replace_current_on_corruption() {
    let state_root = tempfile::tempdir().unwrap();
    let (_one, old) = artifact('a', b"old");
    let (_two, new) = artifact('b', b"new");
    let deploy = DemoDeploy::new(state_root.path().into());
    let selected = target("blue-1", 1);
    deploy.install_local(&selected, None, &old).unwrap();
    let status = deploy
        .install_local(&selected, Some(old.id()), &new)
        .unwrap();
    let stale_dir = deploy.version_path_local(&selected, old.id()).unwrap();
    fs::write(stale_dir.join("bin/extra"), b"unexpected").unwrap();
    assert!(deploy.rollback_local(&selected, new.id()).is_err());
    assert_eq!(deploy.status_local(&selected).unwrap(), status);
}

#[test]
fn rejects_case_colliding_directories_and_credential_paths() {
    let (_src, a) = artifact('a', b"data");
    let mut m = a.manifest;
    m.files.push(Entry {
        path: "Bin/extra".into(),
        ..m.files[0].clone()
    });
    m.files.sort_by(|a, b| a.path.cmp(&b.path));
    assert!(m.calculate_id().is_err());
    m.files[0].path = ".git/config".into();
    assert!(m.calculate_id().is_err());
}
