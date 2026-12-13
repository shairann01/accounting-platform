-- Allow ending an operating-model period (to record a change from a date). Only the end date may change.
GRANT UPDATE (valid_to) ON management_agreement TO lumina_app;
GRANT UPDATE (valid_to) ON ownership TO lumina_app;
